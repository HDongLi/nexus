import type { DatabaseHandle } from "@nexus/db";
import { STOP_GRACE_MS } from "@nexus/sessions";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  FAKE_ASSISTANT,
  SESSIONS,
  capturingLauncher,
  hangingLauncher,
  projectFor,
  sessionOf,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 完工回执的入口与形状（规格 A-25、A-26、A-60、A-61；落库、读与回滚在
 * sessions-receipts-ledger.integration.test.ts，分文件只因为行数上限）：
 * 凭据只开回执入口、随进程结束作废；代理的环境是白名单；入口 public 但处理函数
 * 自己验 Bearer；形状恰好六个键，不合 400 且不落。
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

const HOST = { host: "127.0.0.1:4261" };

const postReceipt = async (
  app: TestApp,
  token: string | undefined,
  body: unknown,
): Promise<{ status: number; body: any; requestId: string }> => {
  const res = await app.app.request(SESSIONS.receipts, {
    method: "POST",
    headers: {
      ...HOST,
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    requestId: res.headers.get("x-request-id") ?? "",
  };
};

const receiptCount = async (): Promise<number> => {
  const rows = await database.db.execute(sql`select count(*)::int as n from receipts`);
  return Number((rows.rows as Array<{ n: number }>)[0]?.n ?? 0);
};

/** 建一个主会话并启动它：拉起时的环境抄进 captured，凭据就在里面（A-25）。 */
async function startMainWithCapture(
  app: TestApp,
  cookie: string,
  projectId: string,
  captured: Array<NodeJS.ProcessEnv>,
): Promise<string> {
  const created = await app.app.request(SESSIONS.sessionsOf(projectId), {
    method: "POST",
    headers: { ...HOST, cookie, "content-type": "application/json" },
    body: JSON.stringify({ kind: "main" }),
  });
  expect(created.status).toBe(201);
  const sessionId = sessionOf({ status: 201, body: await created.json() } as never);
  const started = await app.app.request(SESSIONS.start(projectId, sessionId), {
    method: "POST",
    headers: { ...HOST, cookie, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(started.status).toBe(200);
  const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL;
  if (typeof token !== "string" || token === "") {
    throw new Error("拉起的环境里没有会话凭据");
  }
  return sessionId;
}

describe("凭据（A-25、A-60）", () => {
  it("没带、不对、作废都 401；凭据开不了别的门；回执归凭据的会话；自报归属 400", async () => {
    const captured: Array<NodeJS.ProcessEnv> = [];
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {
      launcher: capturingLauncher(captured, hangingLauncher()),
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      const sessionId = await startMainWithCapture(app, cookie, projectId, captured);
      const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";

      // 三种 401（A-60）：没带、不是 Bearer、编的凭据。
      const none = await postReceipt(app, undefined, { status: "done", report: "没带凭据" });
      expect(none.status).toBe(401);
      expect((none.body as { error?: { code?: string } }).error?.code).toBe(
        "sessions_bad_credential",
      );
      const malformed = await app.app.request(SESSIONS.receipts, {
        method: "POST",
        headers: { ...HOST, "content-type": "application/json", authorization: "Basic abcdef" },
        body: JSON.stringify({ status: "done", report: "不是 Bearer" }),
      });
      expect(malformed.status).toBe(401);
      const unknown = await postReceipt(app, "A".repeat(43), { status: "done", report: "编的" });
      expect(unknown.status).toBe(401);

      // 凭据只开回执这一扇门：拿它去开读回执（user 级）也进不去（A-25）。
      const viaBearer = await app.app.request(SESSIONS.receipts, {
        headers: { ...HOST, authorization: `Bearer ${token}` },
      });
      expect(viaBearer.status).toBe(401);

      // 真凭据：201，回执归凭据所在的会话——工程、沙盒从会话推出来（主会话 sandboxId 是空）。
      const ok = await postReceipt(app, token, { status: "done", report: "活干完了" });
      expect(ok.status).toBe(201);
      const receipt = (ok.body as { receipt?: Record<string, unknown> }).receipt ?? {};
      expect(receipt.sessionId).toBe(sessionId);
      expect(receipt.projectId).toBe(projectId);
      expect(receipt.sandboxId).toBeNull();

      // 自报归属的键，形状校验直接 400（A-60）：归属由凭据说了算。
      const selfReported = await postReceipt(app, token, {
        status: "done",
        report: "想冒名",
        sessionId: "00000000-0000-4000-8000-0000000000ff",
        projectId: "00000000-0000-4000-8000-0000000000fe",
        from: "agent",
      });
      expect(selfReported.status).toBe(400);

      // 停了会话，凭据行随进程结束作废：同一枚凭据再交就 401（A-25）。
      await app.app.request(SESSIONS.stop(projectId, sessionId), {
        method: "POST",
        headers: { ...HOST, cookie, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      // 挂起桩商量不动，强杀要等宽限（STOP_GRACE_MS）到点：等过宽限再判。
      const stopDeadline = performance.now() + STOP_GRACE_MS + 10_000;
      let invalidated = false;
      while (performance.now() < stopDeadline) {
        const again = await postReceipt(app, token, { status: "done", report: "还想再交" });
        if (again.status === 401) {
          invalidated = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      expect(invalidated).toBe(true);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 45_000);
});

describe("代理的环境是白名单（A-26）", () => {
  it("假助手报环境变量名：平台三样在，数据库串、口令长度不在；抄到的环境逐键都在白名单上", async () => {
    const captured: Array<NodeJS.ProcessEnv> = [];
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {
      launcher: capturingLauncher(captured),
      assistants: [
        {
          id: "fake",
          name: "假助手",
          command: [process.execPath, FAKE_ASSISTANT],
          env: { FAKE_REPORT_ENV: "1" },
        },
      ],
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      await startMainWithCapture(app, cookie, projectId, captured);

      // 假助手就绪后交一段环境变量「名字」的清单（只报名字不报值）：等它进轨迹。
      const deadline = performance.now() + 15_000;
      let names: string[] = [];
      while (performance.now() < deadline) {
        const res = await app.app.request(
          SESSIONS.transcript(projectId, captured[0]?.NEXUS_SESSION_ID ?? ""),
          {
            headers: { ...HOST, cookie },
          },
        );
        const transcript = (await res.json()) as { entries: Array<{ kind: string; text: string }> };
        const report = transcript.entries.find((entry) => entry.text.startsWith("环境变量名"));
        if (report !== undefined) {
          names = report.text.split("\n").slice(1);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      expect(names.length).toBeGreaterThan(0);
      // 平台给的三样都在（回执要往哪打、凭据、自己的会话）。
      expect(names).toContain("NEXUS_SESSION_CREDENTIAL");
      expect(names).toContain("NEXUS_SESSION_ID");
      expect(names).toContain("NEXUS_API_BASE");
      // 操作系统最小集也在。
      expect(names).toContain("PATH");
      // 旧系统整包传 process.env 的形状不许回来：数据库串和口令策略都不在。
      expect(names).not.toContain("DATABASE_URL");
      expect(names).not.toContain("PUBLIC_ORIGIN");
      expect(names).not.toContain("PASSWORD_MIN_LENGTH");
      expect(names).not.toContain("DATA_DIR");

      // 白名单逐键对（抄的是真传给子进程的环境）：操作系统的几样 + 平台三样 + 助手自己声明的。
      const allowed = new Set([
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "COMSPEC",
        "TEMP",
        "TMP",
        "HOME",
        "TMPDIR",
        // 2026-12-03 T-0068：Windows 上白名单多一个 USERPROFILE（它的配置目录按这个找）。
        "USERPROFILE",
        "NEXUS_SESSION_CREDENTIAL",
        "NEXUS_SESSION_ID",
        "NEXUS_API_BASE",
        "FAKE_REPORT_ENV",
      ]);
      const env = captured[0] ?? {};
      for (const key of Object.keys(env)) {
        expect(allowed.has(key), `环境里冒出了白名单外的键：${key}`).toBe(true);
      }
      // 凭据的值就是铸出来的那枚，跟库里存的对不上就交不了回执——这个等价性留给凭据用例，
      // 这里只钉「值跟着环境走了一整份」。
      expect(typeof env.NEXUS_SESSION_CREDENTIAL).toBe("string");
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 45_000);
});

describe("形状（A-61）", () => {
  it("三种状态都 201 且回恰好 11 个键；缺项、超长、选项不够、多键逐个 400，一个都不落", async () => {
    const captured: Array<NodeJS.ProcessEnv> = [];
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {
      launcher: capturingLauncher(captured, hangingLauncher()),
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      await startMainWithCapture(app, cookie, projectId, captured);
      const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";

      // 三种状态各来一份结构化的：都 201，回执恰好 11 个键，内容原样进库。
      for (const status of ["done", "blocked", "failed"] as const) {
        const sent = await postReceipt(app, token, {
          status,
          report: `${status} 的报告`,
          asks: [{ key: "next", title: "下一步", options: ["继续", "停下"] }],
          emits: [{ type: "file", object: "out.txt", summary: "写了一个文件" }],
          text: "附言一段",
          audience: "platform",
        });
        expect(sent.status).toBe(201);
        const receipt = (sent.body as { receipt?: Record<string, unknown> }).receipt ?? {};
        expect(Object.keys(receipt).sort()).toEqual([
          "asks",
          "at",
          "audience",
          "emits",
          "projectId",
          "report",
          "sandboxId",
          "seq",
          "sessionId",
          "status",
          "text",
        ]);
        expect(receipt.status).toBe(status);
        expect(receipt.audience).toBe("platform");
        expect(receipt.asks).toEqual([{ key: "next", title: "下一步", options: ["继续", "停下"] }]);
        expect(receipt.emits).toEqual([
          { type: "file", object: "out.txt", summary: "写了一个文件" },
        ]);
        expect(receipt.text).toBe("附言一段");
      }

      // 逐项 400 的清单（A-61 的表）：每一项都不落库。
      const bads: Array<[string, Record<string, unknown>]> = [
        ["缺 report", { status: "done" }],
        ["report 是空的", { status: "done", report: "" }],
        ["report 超过 200 码点", { status: "done", report: "长".repeat(201) }],
        [
          "asks 只有一个选项",
          { status: "done", report: "r", asks: [{ key: "k", title: "t", options: ["单独一项"] }] },
        ],
        [
          "emits 缺 summary",
          { status: "done", report: "r", emits: [{ type: "file", object: "a.txt" }] },
        ],
        ["text 超过 4000 码点", { status: "done", report: "r", text: "长".repeat(4001) }],
        ["audience 不认识的值", { status: "done", report: "r", audience: "everyone" }],
        ["status 不认识的值", { status: "finished", report: "r" }],
        ["多一个自报键", { status: "done", report: "r", from: "agent" }],
      ];
      const before = await receiptCount();
      for (const [label, body] of bads) {
        const bad = await postReceipt(app, token, body);
        expect(bad.status, label).toBe(400);
      }
      expect(await receiptCount()).toBe(before);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 45_000);
});
