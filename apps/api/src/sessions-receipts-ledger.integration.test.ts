import type { DatabaseHandle } from "@nexus/db";
import { createSessionsRepo } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDatabase,
  dumpWarnings,
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  capturingLauncher,
  hangingLauncher,
  projectFor,
  repoThatThrowsAfterWrite,
  sessionOf,
  sessionsEvents,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 回执的落库与读（规格 A-62、A-63、A-69 的回执半边；自入口与形状的文件分出来只因为行数上限）：
 * 事件带请求的 traceId、payload 不带正文；仓储炸了回执和事件一起消失；
 * 读回执带游标、只回看得见的工程，450 条分三页取完。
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

const listReceipts = async (
  app: TestApp,
  cookie: string,
  query: { after?: number; audience?: string; projectId?: string } = {},
): Promise<{
  receipts: Array<Record<string, unknown>>;
  nextAfter: number;
  hasMore: boolean;
}> => {
  const params = new URLSearchParams();
  if (query.after !== undefined) params.set("after", String(query.after));
  if (query.audience !== undefined) params.set("audience", query.audience);
  if (query.projectId !== undefined) params.set("projectId", query.projectId);
  const suffix = params.size === 0 ? "" : `?${params.toString()}`;
  const res = await app.app.request(SESSIONS.receipts + suffix, { headers: { ...HOST, cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as never;
};

/** 回执表里现在的最大序号：库里整个文件共用，造数前先记个游标基线，断言只看自己造的（A-63）。 */
const maxReceiptSeq = async (): Promise<number> => {
  const rows = await database.db.execute(sql`select coalesce(max(seq), 0)::int as n from receipts`);
  return Number((rows.rows as Array<{ n: number }>)[0]?.n ?? 0);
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

describe("落库与事件（A-62、A-69）", () => {
  it("事件带请求的 traceId、payload 不带正文；仓储炸了回执和事件一起消失", async () => {
    const captured: Array<NodeJS.ProcessEnv> = [];
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {
      launcher: capturingLauncher(captured, hangingLauncher()),
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      const sessionId = await startMainWithCapture(app, cookie, projectId, captured);
      const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";
      const reportText = "回执正文要进库不进事件";
      const sent = await postReceipt(app, token, {
        status: "done",
        report: reportText,
        asks: [{ key: "next", title: "下一步", options: ["继续", "停下"] }],
      });
      expect(sent.status).toBe(201);
      const receipt = (sent.body as { receipt?: { seq?: number } }).receipt ?? {};
      const events = await sessionsEvents(database.db, "sessions.receipt.recorded");
      const event = events[events.length - 1];
      expect(event?.trace_id).toBe(sent.requestId);
      expect(event?.subject).toBe(sessionId);
      // payload 只有形状化的键，没有正文（A-67、A-68）。
      expect(Object.keys(event?.payload ?? {}).sort()).toEqual([
        "asksCount",
        "audience",
        "emitsCount",
        "projectId",
        "receiptSeq",
        "sandboxId",
        "sessionId",
        "status",
      ]);
      expect(event?.payload).toMatchObject({
        receiptSeq: receipt.seq,
        asksCount: 1,
        status: "done",
      });
      expect(JSON.stringify(event?.payload)).not.toContain(reportText);
      // 库里的 seq 与事件对上，回执本体在 receipts 表里（report 原样）。
      expect(typeof receipt.seq).toBe("number");
      const rows = await database.db.execute(
        sql`select report, text from receipts where seq = ${receipt.seq}`,
      );
      const stored = (rows.rows as Array<{ report: string; text: string | null }>)[0];
      expect(stored?.report).toBe(reportText);
    } finally {
      await app.sessions.service.shutdown();
    }

    // 回滚（A-69）：回执写了但事件发不出——事务一起退，回执和事件都没有。
    const rollbackRoot = await roots.fresh();
    const throwingRepo = repoThatThrowsAfterWrite();
    const capturedRb: Array<NodeJS.ProcessEnv> = [];
    const rollback = await stageSessions(database.db, rollbackRoot, {
      launcher: capturingLauncher(capturedRb, hangingLauncher()),
      repo: throwingRepo,
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, rollback, "alice-rb");
      const sessionId = await startMainWithCapture(rollback, cookie, projectId, capturedRb);
      const token = capturedRb[capturedRb.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";
      throwingRepo.arm();
      const countBefore = await receiptCount();
      const eventsBefore = await sessionsEvents(database.db, "sessions.receipt.recorded");
      const sent = await postReceipt(rollback, token, { status: "done", report: "会回滚的回执" });
      // 仓储炸了是应用的 internal_error（2026-11-29，审查 D-02①：连码一起断，红时摊日志）。
      expect(sent.status, dumpWarnings(rollback)).toBe(500);
      expect((sent.body as { error?: { code?: string } }).error?.code).toBe("internal_error");
      expect(await receiptCount()).toBe(countBefore);
      expect(await sessionsEvents(database.db, "sessions.receipt.recorded")).toHaveLength(
        eventsBefore.length,
      );
      expect(sessionId).toBeTruthy();
    } finally {
      await rollback.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("读回执：游标与可见性（A-63）", () => {
  it("449 条看得见的分三页取完，看不见的工程的被滤掉；管理员全量；按受众过滤也对", async () => {
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, { launcher: hangingLauncher() });
    try {
      const alice = await projectFor(database.db, app, "alice");
      const bob = await projectFor(database.db, app, "bob");
      const makeSession = async (
        cookie: string,
        projectId: string,
        name: string,
      ): Promise<string> => {
        const created = await app.app.request(SESSIONS.sessionsOf(projectId), {
          method: "POST",
          headers: { ...HOST, cookie, "content-type": "application/json" },
          body: JSON.stringify({ kind: "chat", name }),
        });
        expect(created.status).toBe(201);
        return sessionOf({ status: 201, body: await created.json() } as never);
      };
      const aliceSession = await makeSession(alice.cookie, alice.projectId, "alice-receipts");
      const bobSession = await makeSession(bob.cookie, bob.projectId, "bob-receipts");

      // 造 470 条：绝大多数给 alice，每隔 23 条给 bob 一条（每个 200 条的窗口里都有看不见的）。
      const baseline = await maxReceiptSeq();
      const repo = createSessionsRepo();
      const total = 470;
      for (let i = 0; i < total; i += 50) {
        const batch = Math.min(50, total - i);
        await database.db.transaction(async (tx) => {
          for (let j = i; j < i + batch; j++) {
            const toBob = j % 23 === 0;
            await repo.insertReceipt(tx, {
              sessionId: toBob ? bobSession : aliceSession,
              projectId: toBob ? bob.projectId : alice.projectId,
              sandboxId: null,
              audience: j % 2 === 0 ? "user" : "platform",
              status: "done",
              report: `回执 第 ${String(j)} 份`,
              asks: [],
              emits: [],
              text: null,
              at: new Date(),
            });
          }
        });
      }

      // alice：三页取完 449 条（200 + 200 + 49；bob 拿走 i%23 的 21 条），每页都只看得见自己的工程。
      const pages: Array<{ seqs: number[]; nextAfter: number; hasMore: boolean }> = [];
      let after: number | undefined;
      for (;;) {
        const page = await listReceipts(app, alice.cookie, after === undefined ? {} : { after });
        const seqs = page.receipts.map((receipt) => receipt.seq as number);
        pages.push({ seqs, nextAfter: page.nextAfter, hasMore: page.hasMore });
        expect(page.receipts.every((receipt) => receipt.projectId === alice.projectId)).toBe(true);
        expect(seqs.every((seq, index) => index === 0 || seq > (seqs[index - 1] ?? 0))).toBe(true);
        if (!page.hasMore) break;
        after = page.nextAfter;
      }
      expect(pages.map((page) => page.seqs.length)).toEqual([200, 200, 49]);
      expect(pages[0]?.hasMore).toBe(true);
      expect(pages[1]?.hasMore).toBe(true);
      expect(pages[2]?.hasMore).toBe(false);
      // 页与页接得上：nextAfter 就是下一页第一条的前面那个序号。
      expect(pages[1]?.seqs[0]).toBeGreaterThan(pages[0]?.nextAfter ?? 0);
      const allSeqs = pages.flatMap((page) => page.seqs);
      expect(new Set(allSeqs).size).toBe(allSeqs.length);
      expect(allSeqs).toHaveLength(449);

      // bob 只看得见自己的 21 条。
      const bobPage = await listReceipts(app, bob.cookie, {});
      expect(bobPage.receipts).toHaveLength(21);
      expect(bobPage.receipts.every((receipt) => receipt.projectId === bob.projectId)).toBe(true);
      expect(bobPage.hasMore).toBe(false);

      // 管理员全量 470 条（一页 200，翻到完）；按受众过滤也对。
      await seedUser(database.db, {
        username: "admin-receipts",
        password: "admin-password-1",
        isAdmin: true,
      });
      const admin = await loginAs(app.app, "admin-receipts", "admin-password-1");
      const collectAll = async (
        cookie: string,
        query: { audience?: string; projectId?: string } = {},
      ): Promise<Array<Record<string, unknown>>> => {
        const seen: Array<Record<string, unknown>> = [];
        // 从游标基线起：别的用例交过的回执也在这个共享库里，它们不算这一场的。
        let after: number | undefined = baseline;
        for (;;) {
          const page = await listReceipts(app, cookie, {
            ...(after === undefined ? {} : { after }),
            ...(query.audience === undefined ? {} : { audience: query.audience }),
            ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
          });
          seen.push(...page.receipts);
          if (!page.hasMore) return seen;
          after = page.nextAfter;
        }
      };
      const everything = await collectAll(admin.cookie);
      expect(everything).toHaveLength(470);
      const userOnly = await collectAll(admin.cookie, { audience: "user" });
      expect(userOnly).toHaveLength(235);
      const platformOnly = await collectAll(admin.cookie, { audience: "platform" });
      expect(platformOnly).toHaveLength(235);
      // 按工程过滤：alice 只拿自己的（对管理员也一样）。
      const aliceOnly = await collectAll(admin.cookie, { projectId: alice.projectId });
      expect(aliceOnly).toHaveLength(449);
      expect(aliceOnly.every((receipt) => receipt.projectId === alice.projectId)).toBe(true);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});
