import type { DatabaseHandle } from "@nexus/db";
import type { Inspection } from "@nexus/sessions";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  blockingInspection,
  capturingLauncher,
  hangingLauncher,
  projectFor,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 回执出方向的安检（规格 A-30 的收回执半边、A-31 的回执版；2026-11-29 补——审查 D-03）：
 * 带凭据样式的回执被脱敏落库（落库的是脱敏版）、恒拦桩打到回执路的 422 且什么都不落、
 * ask 选项与 emit 摘要带命中时也拦（拦截判定并线）。入口与形状在 sessions-receipts，
 * 落库与读在 sessions-receipts-ledger——分文件只因为行数上限。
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

const receiptCount = async (): Promise<number> => {
  const rows = await database.db.execute(sql`select count(*)::int as n from receipts`);
  return Number((rows.rows as Array<{ n: number }>)[0]?.n ?? 0);
};

/** 抄凭据的桩装一个应用、建工程、启动主会话：出方向安检的用例共用。 */
async function stageWithCredential(
  extra: Parameters<typeof stageSessions>[2] = {},
): Promise<{ app: TestApp; token: string }> {
  const captured: Array<NodeJS.ProcessEnv> = [];
  const app = await stageSessions(database.db, await roots.fresh(), {
    launcher: capturingLauncher(captured, hangingLauncher()),
    ...extra,
  });
  const { cookie, projectId } = await projectFor(database.db, app, "alice");
  const created = await app.app.request(SESSIONS.sessionsOf(projectId), {
    method: "POST",
    headers: { host: "127.0.0.1:4261", cookie, "content-type": "application/json" },
    body: JSON.stringify({ kind: "main" }),
  });
  expect(created.status).toBe(201);
  const createdBody = (await created.json()) as { session?: { id?: string } };
  const sessionId = createdBody.session?.id;
  if (sessionId === undefined) throw new Error("建会话的回应里没有编号");
  const started = await app.app.request(SESSIONS.start(projectId, sessionId), {
    method: "POST",
    headers: { host: "127.0.0.1:4261", cookie, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(started.status).toBe(200);
  const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";
  if (token === "") throw new Error("拉起的环境里没有会话凭据");
  return { app, token };
}

const postReceipt = async (
  app: TestApp,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> => {
  const res = await app.app.request(SESSIONS.receipts, {
    method: "POST",
    headers: {
      host: "127.0.0.1:4261",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
};

/** 断一份回执被拦：422、码是 sessions_message_blocked（A-31 的回执版）。 */
async function expectBlocked(reply: { status: number; body: any }): Promise<void> {
  expect(reply.status).toBe(422);
  expect((reply.body as { error?: { code?: string } }).error?.code).toBe(
    "sessions_message_blocked",
  );
}

describe("出方向的安检（A-30 的收回执半边，2026-11-29 补——审查 D-03）", () => {
  it("带凭据样式的回执被脱敏落库：库里是脱敏版，原值哪里都不在", async () => {
    const { app, token } = await stageWithCredential();
    try {
      const secret = "ghp_0123456789abcdefghijklmn";
      const sent = await postReceipt(app, token, {
        status: "done",
        report: `活干完了，顺手贴一下 ${secret}`,
        asks: [{ key: "next", title: "下一步", options: [`继续用 ${secret}`, "停下"] }],
      });
      expect(sent.status).toBe(201);
      const receipt =
        (sent.body as { receipt?: { report?: string; asks?: Array<{ options?: string[] }> } })
          .receipt ?? {};
      // report 与 ask 选项都换成 [REDACTED:类型]，回应（=库行的原样）里没有原令牌。
      expect(receipt.report).toContain("[REDACTED:github-token]");
      expect(receipt.asks?.[0]?.options?.[0]).toContain("[REDACTED:github-token]");
      expect(JSON.stringify(receipt)).not.toContain(secret);
      // 直读库再核一遍：落库的就是脱敏版（A-32 的回执版）。
      const rows = await database.db.execute(sql`select report, asks from receipts`);
      const stored = JSON.stringify((rows.rows as Array<unknown>)[0]);
      expect(stored).toContain("[REDACTED:github-token]");
      expect(stored).not.toContain(secret);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 45_000);

  it("恒拦的检查件打到回执路：422 且什么都不落（A-31 的回执版）", async () => {
    const { app, token } = await stageWithCredential({ inspect: blockingInspection });
    try {
      const before = await receiptCount();
      await expectBlocked(await postReceipt(app, token, { status: "done", report: "什么都拦" }));
      expect(await receiptCount()).toBe(before);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 45_000);

  it("ask 的选项、emit 的摘要带命中时也拦：422 且什么都不落（拦截判定并线，审查 D-03）", async () => {
    // 只在带标记的字段上判拦截：asks/emits 这两个此前被忽略 verdict 的字段就隔离出来了。
    const marker: Inspection = (text) => ({
      text,
      hits: [],
      verdict: text.includes("拦我") ? "blocked" : "passed",
    });
    const { app, token } = await stageWithCredential({ inspect: marker });
    try {
      const before = await receiptCount();
      await expectBlocked(
        await postReceipt(app, token, {
          status: "done",
          report: "报告不拦",
          asks: [{ key: "next", title: "下一步", options: ["继续", "拦我"] }],
        }),
      );
      await expectBlocked(
        await postReceipt(app, token, {
          status: "done",
          report: "报告不拦",
          emits: [{ type: "file", object: "out.txt", summary: "拦我的摘要" }],
        }),
      );
      expect(await receiptCount()).toBe(before);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 45_000);
});
