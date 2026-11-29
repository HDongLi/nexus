import type { DatabaseHandle } from "@nexus/db";
import type { Timers } from "@nexus/sessions";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SESSIONS,
  capturingStdin,
  leaksPath,
  projectFor,
  stageSessions,
  uploadForm,
} from "./testing/sessions.ts";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 附件（规格 A-39…A-43）：一档上限多一字节 413 且盘上无文件、空文件 400、文件名取基本名、
 * 消息里投给代理的命令带附件的结构化字段而条目里没有路径（2026-11-29 修订，审查 D-01）、
 * 自净按拨表走（没人上传也清）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

function fakeTimers(): Timers & { tick(ms: number): void } {
  let current = Date.now();
  let counter = 0;
  const scheduled: Array<{ id: number; at: number; callback: () => void }> = [];
  return {
    set(callback, delayMs) {
      counter += 1;
      scheduled.push({ id: counter, at: current + delayMs, callback });
      return { id: counter };
    },
    clear(handle) {
      const index = scheduled.findIndex((timer) => timer.id === handle.id);
      if (index >= 0) scheduled.splice(index, 1);
    },
    tick(ms) {
      current += ms;
      for (const timer of scheduled.filter((entry) => entry.at <= current).splice(0)) {
        const index = scheduled.findIndex((entry) => entry.id === timer.id);
        if (index >= 0) scheduled.splice(index, 1);
        timer.callback();
      }
    },
  };
}

async function freshStage(options: Parameters<typeof stageSessions>[2] = {}): Promise<{
  app: TestApp;
  cookie: string;
  projectId: string;
  sessionId: string;
  dataDir: string;
  attachmentsDir: string;
}> {
  const root = await roots.fresh();
  const dataDir = join(root, "data");
  const app = await stageSessions(database.db, root, { ...options, dataDir });
  const { cookie, projectId } = await projectFor(database.db, app, "alice");
  const createdRes = await app.app.request(SESSIONS.sessionsOf(projectId), {
    method: "POST",
    headers: { cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
    body: JSON.stringify({ kind: "main" }),
  });
  const created = (await createdRes.json()) as { session: { id: string } };
  return {
    app,
    cookie,
    projectId,
    sessionId: created.session.id,
    dataDir,
    attachmentsDir: join(dataDir, "attachments"),
  };
}

describe("上限与形状（A-39、A-40、A-41）", () => {
  it("图片 10 MB 到点 201，多一字节 413 且盘上无文件；文件 20 MB 同款", async () => {
    const setup = await freshStage();
    try {
      const atLimit = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "图.png",
        content: Buffer.alloc(10 * 1024 * 1024),
        type: "image/png",
      });
      expect(atLimit.status).toBe(201);
      const body = (atLimit.body as { attachment?: Record<string, unknown> }).attachment;
      expect(body ? Object.keys(body).sort() : []).toEqual(["id", "kind", "name", "size"]);
      expect(body?.kind).toBe("image");
      expect(body?.size).toBe(10 * 1024 * 1024);

      const overImage = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "超.png",
        content: Buffer.alloc(10 * 1024 * 1024 + 1),
        type: "image/png",
      });
      expect(overImage.status).toBe(413);
      expect((overImage.body as { error?: { code?: string } }).error?.code).toBe(
        "sessions_attachment_too_large",
      );

      const atFileLimit = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "包.bin",
        content: Buffer.alloc(20 * 1024 * 1024),
      });
      expect(atFileLimit.status).toBe(201);
      expect((atFileLimit.body as { attachment?: { kind?: string } }).attachment?.kind).toBe(
        "file",
      );
      const overFile = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "超.bin",
        content: Buffer.alloc(20 * 1024 * 1024 + 1),
      });
      expect(overFile.status).toBe(413);
      // 被拒的不在盘上留文件（A-40）：目录里只有成功的那两个。
      const listing = await readdir(setup.attachmentsDir);
      expect(listing).toHaveLength(2);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 60_000);

  it("空文件 400；中文名、带路径的名、带引号的名都取基本名按原样存；扩展名定 kind", async () => {
    const setup = await freshStage();
    try {
      const empty = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "空.txt",
        content: Buffer.alloc(0),
      });
      expect(empty.status).toBe(400);

      const named = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "wrong/dir/截图 v2.png",
        content: Buffer.from("png-bytes"),
        type: "application/octet-stream",
      });
      expect(named.status).toBe(201);
      const attachment = (named.body as { attachment?: { name?: string; kind?: string } })
        .attachment;
      // 带路径的名取基本名（A-41）；扩展名 .png 就算图片，声明类型不是图也算。
      expect(attachment?.name).toBe("截图 v2.png");
      expect(attachment?.kind).toBe("image");
      const listing = await readdir(setup.attachmentsDir);
      expect(listing.every((name) => /^[0-9a-f-]{36}\.png$/.test(name))).toBe(true);
      const stored = await readFile(join(setup.attachmentsDir, listing[0] ?? ""));
      expect(stored.toString()).toBe("png-bytes");
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("附件在消息里（A-42）", () => {
  it("投给代理的命令带附件的结构化字段（路径、名字、编号），正文只带人的话；条目与助手回声里都没有路径", async () => {
    // 抄下写进代理标准输入的每一行：投递命令的形状在这里直接观测（2026-11-29，审查 D-01）。
    const stdinLines: string[] = [];
    const setup = await freshStage({ launcher: capturingStdin(stdinLines) });
    try {
      const up1 = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "一.png",
        content: Buffer.from("first-image"),
        type: "image/png",
      });
      const up2 = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "二.pdf",
        content: Buffer.from("second-doc"),
      });
      expect([up1.status, up2.status]).toEqual([201, 201]);
      const id1 = (up1.body as { attachment?: { id?: string } }).attachment?.id ?? "";
      const id2 = (up2.body as { attachment?: { id?: string } }).attachment?.id ?? "";

      const sentRes = await setup.app.app.request(
        SESSIONS.messages(setup.projectId, setup.sessionId),
        {
          method: "POST",
          headers: {
            cookie: setup.cookie,
            host: "127.0.0.1:4261",
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: "看这两张", attachments: [id1, id2] }),
        },
      );
      const sent = {
        status: sentRes.status,
        body: (await sentRes.json()) as Record<string, unknown>,
      };
      expect(sent.status).toBe(201);
      const entry = (
        sent.body as { entry?: { attachments?: Array<Record<string, unknown>>; text?: string } }
      ).entry;
      // 条目里只有编号、名字、大小（A-42），文本不含路径。
      expect(entry?.attachments?.map((ref) => Object.keys(ref).sort())).toEqual([
        ["id", "name", "size"],
        ["id", "name", "size"],
      ]);
      expect(entry?.text ?? "").not.toContain(setup.dataDir);

      // 假助手把收到的附件**名字**（不报路径）回成一段：代理收到了两个附件（不泄密的观测证据，D-01）。
      const deadline = performance.now() + 15_000;
      let reportText = "";
      let transcriptEntries: Array<{ kind: string; text: string }> = [];
      while (performance.now() < deadline) {
        const res = await setup.app.app.request(
          SESSIONS.transcript(setup.projectId, setup.sessionId),
          {
            headers: { cookie: setup.cookie, host: "127.0.0.1:4261" },
          },
        );
        const transcript = (await res.json()) as {
          entries: Array<{ kind: string; text: string }>;
        };
        transcriptEntries = transcript.entries;
        const report = transcriptEntries.find((row) => row.text.includes("收到 2 个附件"));
        if (report !== undefined) {
          reportText = report.text;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      expect(reportText).toBe("收到 2 个附件：一.png、二.pdf");

      // 轨迹整页（用户条目、助手条目都在内）没有服务器路径：D-01 修的口子（A-06、A-74）。
      for (const row of transcriptEntries) {
        expect(leaksPath(row.text, setup.dataDir), `条目 ${String(row.kind)} 带了路径`).toBe(false);
      }

      // 投递命令（执行器这侧的观测）：正文只带人的话；路径、名字、编号在结构化字段里。
      const commands = stdinLines
        .map((line) => JSON.parse(line) as { type: string; text?: string })
        .filter((command) => command.type === "message");
      expect(commands).toHaveLength(1);
      const command = commands[0] as {
        text?: string;
        attachments?: Array<{ path: string; name: string; id: string }>;
      };
      expect(command.text).toBe("看这两张");
      expect(leaksPath(command.text ?? "", setup.dataDir)).toBe(false);
      expect(command.attachments).toEqual([
        { path: join(setup.attachmentsDir, `${id1}.png`), name: "一.png", id: id1 },
        { path: join(setup.attachmentsDir, `${id2}.pdf`), name: "二.pdf", id: id2 },
      ]);
      // 文件都在盘上：代理按路径读得到（A-42 的验收原样保留）。
      for (const id of [id1, id2]) {
        const files = await readdir(setup.attachmentsDir);
        expect(files.some((name) => name.startsWith(id))).toBe(true);
      }

      // 不存在的编号：400，轨迹不落。
      const bad = await setup.app.app.request(SESSIONS.messages(setup.projectId, setup.sessionId), {
        method: "POST",
        headers: {
          cookie: setup.cookie,
          host: "127.0.0.1:4261",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text: " ghosts",
          attachments: ["00000000-0000-4000-8000-0000000000ff"],
        }),
      });
      expect(bad.status).toBe(400);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 45_000);
});

describe("自净（A-43）", () => {
  it("过期的附件被清掉，新的留下；没人上传的那一轮也跑（拨表）", async () => {
    const timers = fakeTimers();
    const setup = await freshStage({ timers });
    try {
      const old = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "旧的.txt",
        content: Buffer.from("old"),
      });
      const fresh = await uploadForm(setup.app.app, setup.cookie, setup.projectId, {
        name: "新的.txt",
        content: Buffer.from("new"),
      });
      expect([old.status, fresh.status]).toEqual([201, 201]);
      const oldId = (old.body as { attachment?: { id?: string } }).attachment?.id ?? "";
      const freshId = (fresh.body as { attachment?: { id?: string } }).attachment?.id ?? "";
      const oldPath = join(setup.attachmentsDir, `${oldId}.txt`);
      const freshPath = join(setup.attachmentsDir, `${freshId}.txt`);
      expect((await stat(oldPath)).isFile()).toBe(true);

      // 拨过保留期一天：自净的定时器还没到点，跑一遍启动时那一遍也不删（没过期）。
      timers.tick(24 * 60 * 60 * 1000);
      // 拨到第 6 小时的清理拍上：过期 14 天，此刻 1 天，清不掉。
      timers.tick(6 * 60 * 60 * 1000);
      expect((await stat(oldPath)).isFile()).toBe(true);

      // 造一行远早于保留期的库行（模块的时钟是测试基线 T0=2026-11-27，取 2026-10-01：早于 T0-14 天），
      // 盘上的文件还在；再拨一拍：旧的没了，新的在；这就是没人上传的一轮。
      const { sql } = await import("drizzle-orm");
      await database.db.execute(
        sql`update session_attachments set created_at = '2026-10-01 00:00:00+00' where id = ${oldId}`,
      );
      timers.tick(6 * 60 * 60 * 1000);
      // tick 同步点火定时器，自净的库查询和删文件在其后异步完成：等到文件真没了（有界轮询）。
      const goneDeadline = performance.now() + 10_000;
      for (;;) {
        try {
          await stat(oldPath);
        } catch {
          break;
        }
        if (performance.now() > goneDeadline) throw new Error("自净没把过期附件清掉");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect((await stat(freshPath)).isFile()).toBe(true);
      const listing = await readdir(setup.attachmentsDir);
      expect(listing).toHaveLength(1);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 45_000);
});
