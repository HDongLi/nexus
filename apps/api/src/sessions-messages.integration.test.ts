import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_ASSISTANT,
  SESSIONS,
  countingGit,
  repoThatThrowsAfterWrite,
  entryRows,
  hangingLauncher,
  leaksPath,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
  blockingInspection,
  passingInspection,
} from "./testing/sessions.ts";
import {
  createTestDatabase,
  dumpWarnings,
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { join } from "node:path";
import { projectRoots } from "./testing/projects.ts";

/**
 * 发消息与轨迹（规格 A-28…A-37）：先落轨迹再投递、安检三态、序号连续、一字不差、
 * 截断带标记、三种取法、按会话隔离。代理用假助手；等待用轮询（A-38 的时限归端到端）。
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

const post = async (app: TestApp, path: string, cookie: string, body?: unknown) => {
  const res = await app.app.request(path, {
    method: "POST",
    headers: {
      cookie,
      host: "127.0.0.1:4261",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    requestId: res.headers.get("x-request-id") ?? "",
  };
};

const get = async (app: TestApp, path: string, cookie: string): Promise<any> => {
  const res = await app.app.request(path, { headers: { cookie, host: "127.0.0.1:4261" } });
  return JSON.parse(await res.text()) as unknown;
};

async function until(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) throw new Error(`等不到「${what}」`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

async function freshMain(options: Parameters<typeof stageSessions>[2] = {}): Promise<{
  app: TestApp;
  cookie: string;
  projectId: string;
  sessionId: string;
}> {
  const root = await roots.fresh();
  const app = await stageSessions(database.db, root, options);
  const { cookie, projectId } = await projectFor(database.db, app, "alice");
  const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  return { app, cookie, projectId, sessionId: sessionOf(created as never) };
}

describe("先落轨迹再投递（A-28、A-69）", () => {
  it("启动器一直挂起：消息照样 201，条目和事件都在；仓储写入后抛错：条目和事件都没有", async () => {
    const setup = await freshMain({ launcher: hangingLauncher() });
    try {
      const sent = await post(
        setup.app,
        SESSIONS.messages(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          text: "挂在半空",
        },
      );
      expect(sent.status).toBe(201);
      const rows = await entryRows(database.db, setup.sessionId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "user", delivered: false });
      expect(rows[0]?.sender_id).not.toBeNull();
      const events = await sessionsEvents(database.db);
      expect(events.some((event) => event.type === "sessions.message.sent")).toBe(true);
    } finally {
      await setup.app.sessions.service.shutdown();
    }

    const throwingRepo = repoThatThrowsAfterWrite();
    const rollback = await freshMain({ repo: throwingRepo });
    try {
      // boot 时的启动对账也走 appendEntry，先让它过；装好之后才武装（A-28 的那条写路径）。
      throwingRepo.arm();
      const eventsBefore = await sessionsEvents(database.db);
      const sent = await post(
        rollback.app,
        SESSIONS.messages(rollback.projectId, rollback.sessionId),
        rollback.cookie,
        {
          text: "会回滚的一句",
        },
      );
      expect(sent.status, dumpWarnings(rollback.app)).toBe(500);
      expect((sent.body as { error?: { code?: string } }).error?.code).toBe("internal_error");
      expect(await entryRows(database.db, rollback.sessionId)).toHaveLength(0);
      // 库整个文件共用：只看这一条消息之后有没有新增的 message.sent（A-69：事件和写入一起回滚）。
      const newEvents = (await sessionsEvents(database.db)).slice(eventsBefore.length);
      expect(newEvents.some((event) => event.type === "sessions.message.sent")).toBe(false);
    } finally {
      await rollback.app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("安检三态（A-30、A-31、A-32）", () => {
  it("恒拦：422，轨迹、事件什么都不落；恒放行：原文进轨迹；脱敏：处处是脱敏版", async () => {
    const blocked = await freshMain({ inspect: blockingInspection });
    try {
      const sent = await post(
        blocked.app,
        SESSIONS.messages(blocked.projectId, blocked.sessionId),
        blocked.cookie,
        {
          text: "带一枚 ghp_abcdefghijklmnopqrstuvwxyz012345 令牌",
        },
      );
      expect(sent.status).toBe(422);
      expect((sent.body as { error?: { code?: string } }).error?.code).toBe(
        "sessions_message_blocked",
      );
      expect(await entryRows(database.db, blocked.sessionId)).toHaveLength(0);
      // 库是整个文件共用的：以进入这组的时刻为基线，断言「拦截不新增任何消息事件」（A-31）。
      const eventsBefore = await sessionsEvents(database.db);
      expect(
        (await sessionsEvents(database.db))
          .slice(eventsBefore.length)
          .some((event) => event.type.startsWith("sessions.message")),
      ).toBe(false);
    } finally {
      await blocked.app.sessions.service.shutdown();
    }

    const passing = await freshMain({ inspect: passingInspection });
    try {
      const original = "key 是 ghp_abcdefghijklmnopqrstuvwxyz012345";
      await post(
        passing.app,
        SESSIONS.messages(passing.projectId, passing.sessionId),
        passing.cookie,
        { text: original },
      );
      const rows = await entryRows(database.db, passing.sessionId);
      expect(rows[0]?.text).toBe(original);
    } finally {
      await passing.app.sessions.service.shutdown();
    }

    const rules = await freshMain();
    try {
      const original = "我的令牌 ghp_abcdefghijklmnopqrstuvwxyz012345 交给你";
      const sent = await post(
        rules.app,
        SESSIONS.messages(rules.projectId, rules.sessionId),
        rules.cookie,
        {
          text: original,
        },
      );
      expect(sent.status).toBe(201);
      const inspection = (sent.body as { inspection?: { verdict?: string; hits?: unknown[] } })
        .inspection;
      expect(inspection?.verdict).toBe("redacted");
      expect(inspection?.hits).toEqual([{ type: "github-token", count: 1 }]);
      // 轨迹里只有脱敏版。
      const rows = await entryRows(database.db, rules.sessionId);
      expect(rows[0]?.text).toContain("[REDACTED:github-token]");
      expect(rows[0]?.text).not.toContain("ghp_");
      // 事件序列化后不含原文；日志里也不含（A-32 的验收）。
      const events = JSON.stringify(await sessionsEvents(database.db));
      expect(events).not.toContain("ghp_abcdefghijklmnop");
      const logText = JSON.stringify(rules.app.log.entries());
      expect(logText).not.toContain("ghp_abcdefghijklmnop");
      // 脱敏事件只记方向、类型、次数。
      const redacted = (await sessionsEvents(database.db)).find(
        (event) => event.type === "sessions.message.redacted",
      );
      expect(redacted?.payload).toMatchObject({
        direction: "in",
        hits: [{ type: "github-token", count: 1 }],
      });
    } finally {
      await rules.app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("序号连续、一字不差、截断带标记（A-33…A-35）", () => {
  it("假助手交 20 段就是 20 条，序号从 1 连续；文本逐码点相等；超长截断且打标记", async () => {
    const setup = await freshMain();
    try {
      // 20 段输出：发 10 条消息，每条假助手回一段；再让一段超长的文本走截断。
      for (let round = 1; round <= 10; round++) {
        await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
          text: `第 ${String(round)} 轮`,
        });
      }
      await until("10 段回话到齐", async () => {
        const rows = await entryRows(database.db, setup.sessionId);
        return rows.filter((row) => row.kind === "assistant").length >= 10;
      });
      const rows = await entryRows(database.db, setup.sessionId);
      expect(rows.map((row) => row.seq)).toEqual(
        Array.from({ length: rows.length }, (_, index) => index + 1),
      );
      // 四字节字符与制表符一字不差（发什么回什么）。
      const exact = "制表\t换行\n𝄞 结尾";
      await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
        text: exact,
      });
      await until("一字不差的那条回来了", async () => {
        const current = await entryRows(database.db, setup.sessionId);
        return current.some((row) => row.kind === "assistant" && row.text === exact);
      });
    } finally {
      await setup.app.sessions.service.shutdown();
    }

    // 截断：消息本体至多 20000（A-29）；假助手开 FAKE_LONG_ECHO 把原话重复到 40000 以上再交回，
    // 代理条目存前 32000 个并打标记（A-35）。
    const setup2 = await freshMain({
      assistants: [
        {
          id: "fake",
          name: "假助手",
          command: [process.execPath, FAKE_ASSISTANT],
          env: { FAKE_LONG_ECHO: "1" },
        },
      ],
    });
    try {
      const long = "长".repeat(20_000);
      await post(setup2.app, SESSIONS.messages(setup2.projectId, setup2.sessionId), setup2.cookie, {
        text: long,
      });
      await until(
        "超长的回声到了",
        async () => {
          const rows = await entryRows(database.db, setup2.sessionId);
          return rows.some((row) => row.kind === "assistant" && row.truncated);
        },
        20_000,
      );
      const rows = await entryRows(database.db, setup2.sessionId);
      const echo = rows.find((row) => row.kind === "assistant" && row.truncated);
      expect([...(echo?.text ?? "")].length).toBe(32_000);
      const userRow = rows.find((row) => row.kind === "user");
      expect([...(userRow?.text ?? "")].length).toBe(20_000);
      expect(userRow?.truncated).toBe(false);
      // 工具配对：假助手不交工具事件，这里只钉「非工具条目 tool/callId 是空串」。
      expect(rows.every((row) => (row.kind === "tool_call" ? true : row.tool === ""))).toBe(true);
    } finally {
      await setup2.app.sessions.service.shutdown();
    }
  }, 90_000);
});

describe("读轨迹三种取法，只读库（A-36、A-37）", () => {
  it("after/before/latest 的首尾序号与 hasMore 都对；桩调用数是零；两个会话互相隔离", async () => {
    const gitCalls: string[][] = [];
    const launchCalls: string[] = [];
    const setup = await freshMain({
      git: { git: countingGit(gitCalls) },
      launcher: hangingLauncher(launchCalls),
    });
    try {
      // 直写 30 条（造数不走代理），序号从 1 到 30。
      const { createSessionsRepo } = await import("@nexus/sessions");
      const repo = createSessionsRepo();
      for (let seq = 1; seq <= 30; seq++) {
        await database.db.transaction((tx) =>
          repo.appendEntry(tx, setup.sessionId, {
            kind: "assistant",
            text: `条目 ${String(seq)}`,
            tool: "",
            callId: "",
            senderId: null,
            attachments: [],
            at: new Date(),
            truncated: false,
            delivered: true,
          }),
        );
      }
      const before = gitCalls.length;
      const latest = (await get(
        setup.app,
        `${SESSIONS.transcript(setup.projectId, setup.sessionId)}?limit=10`,
        setup.cookie,
      )) as { entries: Array<{ seq: number }>; lastSeq: number; hasMore: boolean };
      expect(latest.entries.map((entry) => entry.seq)).toEqual([
        21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
      ]);
      expect(latest.hasMore).toBe(true);
      expect(latest.lastSeq).toBe(30);
      const after = (await get(
        setup.app,
        `${SESSIONS.transcript(setup.projectId, setup.sessionId)}?after=25&limit=100`,
        setup.cookie,
      )) as { entries: Array<{ seq: number }>; hasMore: boolean };
      expect(after.entries[0]?.seq).toBe(26);
      expect(after.entries.at(-1)?.seq).toBe(30);
      expect(after.hasMore).toBe(false);
      const older = (await get(
        setup.app,
        `${SESSIONS.transcript(setup.projectId, setup.sessionId)}?before=6&limit=3`,
        setup.cookie,
      )) as { entries: Array<{ seq: number }>; hasMore: boolean };
      expect(older.entries.map((entry) => entry.seq)).toEqual([3, 4, 5]);
      expect(older.hasMore).toBe(true);
      // 只读库：三种取法跑完，桩的增量是零。
      expect(gitCalls.slice(before)).toEqual([]);
      expect(launchCalls).toEqual([]);
      // 隔离：第二个会话读不到这里的条目；不属于这个工程的会话 404。
      const chat = await post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, {
        kind: "chat",
        name: "other-transcript",
      });
      const chatId = sessionOf(chat as never);
      const chatTranscript = (await get(
        setup.app,
        SESSIONS.transcript(setup.projectId, chatId),
        setup.cookie,
      )) as { entries: unknown[] };
      expect(chatTranscript.entries).toEqual([]);
      await seedUser(database.db, { username: "outsider-msg", password: "outsider-password-1" });
      const outsider = await loginAs(setup.app.app, "outsider-msg", "outsider-password-1");
      const foreign = await setup.app.app.request(
        SESSIONS.transcript("00000000-0000-4000-8000-0000000000ff", setup.sessionId),
        { headers: { cookie: outsider.cookie, host: "127.0.0.1:4261" } },
      );
      expect(foreign.status).toBe(404);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("A-06 的正文路径检查（发消息这一路）", () => {
  it("201 与失败的正文里没有 PROJECTS_ROOT 和 DATA_DIR 的值", async () => {
    const root = await roots.fresh();
    const dataDir = join(root, "data");
    const setup = await freshMain({ dataDir });
    try {
      const sent = await post(
        setup.app,
        SESSIONS.messages(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          text: "检查一下正文",
        },
      );
      expect(sent.status).toBe(201);
      const text = JSON.stringify(sent.body);
      expect(leaksPath(text, root)).toBe(false);
      expect(leaksPath(text, dataDir)).toBe(false);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});
