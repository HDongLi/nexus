import type { DatabaseHandle } from "@nexus/db";
import { STOP_GRACE_MS } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { createHarness, createSandbox, newProject, sandboxOf, until } from "./testing/sandboxes.ts";
import {
  FAKE_ASSISTANT,
  SESSIONS,
  capturingLauncher,
  entryRows,
  hangingLauncher,
  leaksPath,
  projectFor,
  rawSession,
  repoThatThrowsAfterWrite,
  sessionOf,
  sessionRows,
  sessionsEvents,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 平台是代理的监护人（规格 A-64…A-69）：关停 15 秒内收掉每个进程；启动时对账把在跑的统一标成
 * 「平台重启时停的」；没送达的消息在轨迹里有说明、不自动重投；事件逐场景对表——
 * 类型、source、subject、payload 的键集合、traceId，正文与路径与凭据哪里都不去；
 * 写库和发事件同一个事务，仓储炸了两者一起消失。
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

const credentialCount = async (sessionId: string): Promise<number> => {
  const rows = await database.db.execute(
    sql`select count(*)::int as n from session_credentials where session_id = ${sessionId}`,
  );
  return Number((rows.rows as Array<{ n: number }>)[0]?.n ?? 0);
};

const request = async (
  app: TestApp,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; body: any; requestId: string }> => {
  const res = await app.app.request(path, {
    method: "POST",
    headers: {
      ...HOST,
      cookie,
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

describe("关停（A-64）", () => {
  it("长回合的代理在关停里收掉：15 秒内落定，stopped/platform，这一轮在轨迹里说明，凭据作废", async () => {
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {
      assistants: [
        {
          id: "fake",
          name: "假助手",
          command: [process.execPath, FAKE_ASSISTANT],
          env: { FAKE_MODE: "long_turn" },
        },
      ],
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      const created = await request(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
      const sessionId = sessionOf(created as never);
      await request(app, SESSIONS.start(projectId, sessionId), cookie, {});
      // 长回合：消息进去就是一轮没完的活，working 翻真。
      await request(app, SESSIONS.messages(projectId, sessionId), cookie, { text: "长回合的活" });
      const workDeadline = performance.now() + 15_000;
      for (;;) {
        const row = await rawSession(database.db, sessionId);
        if (row?.working === true) break;
        if (performance.now() > workDeadline) throw new Error("代理没进工作态");
        await new Promise((resolve) => setTimeout(resolve, 60));
      }

      const startedAt = performance.now();
      await app.sessions.service.shutdown();
      const elapsed = performance.now() - startedAt;
      expect(elapsed).toBeLessThan(15_000);

      const row = await rawSession(database.db, sessionId);
      expect(row?.status).toBe("stopped");
      expect(row?.last_exit_reason).toBe("platform");
      // 这一轮被打断在轨迹里有一条系统条目（A-64）。
      const entries = await entryRows(database.db, sessionId);
      expect(
        entries.some((entry) => entry.kind === "system" && entry.text.includes("没有做完")),
      ).toBe(true);
      // 凭据随进程结束作废（A-25、A-64）。
      expect(await credentialCount(sessionId)).toBe(0);
      // 关停发的 stopped 事件没有请求号（对账与关停都不带，设计 04「事件」）。
      const stopped = (await sessionsEvents(database.db, "sessions.session.stopped")).at(-1);
      expect(stopped?.payload).toMatchObject({ sessionId, reason: "platform" });
      expect(stopped?.trace_id).toBeNull();
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("启动对账（A-65、A-66）", () => {
  it("库里 running 的会话置 stopped/platform_restart、轨迹说明、凭据删光、没送达的有说明；再发消息能续上", async () => {
    // 崩溃前的世界：挂起的桩把会话挂在拉起中，消息落了库没投出去；随后把行直写成 running——
    // 规格的验收就是「表里一个 running 的会话」，内存登记随崩溃消失，没人来改表。
    const captured: Array<NodeJS.ProcessEnv> = [];
    const rootBefore = await roots.fresh();
    const before = await stageSessions(database.db, rootBefore, {
      launcher: capturingLauncher(captured, hangingLauncher()),
    });
    const { cookie, projectId } = await projectFor(database.db, before, "alice");
    const created = await request(before, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
    const sessionId = sessionOf(created as never);
    await request(before, SESSIONS.start(projectId, sessionId), cookie, {});
    const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";
    const sent = await request(before, SESSIONS.messages(projectId, sessionId), cookie, {
      text: "没来得及投递的一句",
    });
    expect(sent.status).toBe(201);
    await database.db.execute(
      sql`update sessions set status = 'running', working = true where id = ${sessionId}`,
    );
    const entriesBefore = await entryRows(database.db, sessionId);
    expect(entriesBefore.some((entry) => entry.delivered === false)).toBe(true);

    // 重启：新的组合根起在同一个库、同一个仓库根上（裸仓和说会话的检出都在那边），对账在迁移之后跑。
    const after = await stageSessions(database.db, rootBefore, {});
    try {
      const row = await rawSession(database.db, sessionId);
      expect(row?.status).toBe("stopped");
      expect(row?.last_exit_reason).toBe("platform_restart");
      // 对话一条不少：原来的都在，多了一条平台重启的说明和一条没送达的说明。
      const entries = await entryRows(database.db, sessionId);
      expect(entries.length).toBe(entriesBefore.length + 2);
      expect(entries.some((entry) => entry.text.includes("平台重启过"))).toBe(true);
      expect(entries.some((entry) => entry.text.includes("没有送达"))).toBe(true);
      // 原条目保持没送达：不自动重投（A-66），说明就落在它后面。
      const undelivered = entries.find(
        (entry) => entry.delivered === false && entry.kind === "user",
      );
      expect(undelivered?.text).toBe("没来得及投递的一句");
      const noteIndex = entries.findIndex((entry) => entry.text.includes("没有送达"));
      const userIndex = entries.findIndex((entry) => entry.kind === "user");
      expect(noteIndex).toBeGreaterThan(userIndex);
      // 凭据删光（A-25 在重启后也得成立）：旧凭据交回执 401。
      expect(await credentialCount(sessionId)).toBe(0);
      const res = await after.app.request(SESSIONS.receipts, {
        method: "POST",
        headers: { ...HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ status: "done", report: "重启前的凭据" }),
      });
      expect(res.status).toBe(401);

      // 再发消息能续上（A-65）：自动拉起新的代理，轨迹接着长。
      const again = await request(after, SESSIONS.messages(projectId, sessionId), cookie, {
        text: "重启后的第一句",
      });
      expect(again.status).toBe(201);
      const echoDeadline = performance.now() + 15_000;
      for (;;) {
        const current = await entryRows(database.db, sessionId);
        if (current.some((entry) => entry.kind === "assistant")) break;
        if (performance.now() > echoDeadline) throw new Error("重启后的代理没有回话");
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      const afterEntries = await entryRows(database.db, sessionId);
      expect(afterEntries.some((entry) => entry.text === "重启后的第一句")).toBe(true);
    } finally {
      await after.sessions.service.shutdown();
      // 崩溃前的那个应用没走过关停：现在收掉它内存里的桩（表已经对账过了，这里只是收拾测试现场）。
      await before.sessions.service.shutdown();
    }
  }, 90_000);
});

describe("启动对账补记收起（A-78，2026-12-01 T-0065）", () => {
  it("沙盒已废弃、会话还没收起的记录：重启对账之后是收起的、清单里没有它，没有新事件；再重启不改写", async () => {
    const root = await roots.fresh();
    const before = await stageSessions(database.db, root);
    let after: TestApp | undefined; // 重启后的应用；外层的 finally 统一收掉（关停两次是安全的）
    try {
      const h = createHarness(database.db, before, root);
      const p = await newProject(h, "reboot-arch");
      const sandbox = sandboxOf(await createSandbox(h, p, "old-discard"));
      const sessionRow = () => rawSession(database.db, sandbox.sessionId);
      // 先等这个沙盒的代理报了就绪：它的 started 事件要落在基线之前，不然「对账不发事件」会被它撞红。
      await until(database.db, "旧沙盒的代理就绪", async () =>
        (await sessionsEvents(database.db, "sessions.session.started")).some(
          (event) => event.subject === sandbox.sessionId,
        ),
      );
      // A-77 之前的废弃：沙盒记了废弃，会话没有收起（那时还没有连带收起）。直写表造这条记录。
      const markDiscarded = sql`update sandboxes set discarded_at = now() where id = ${sandbox.id}`;
      await database.db.execute(markDiscarded);
      expect((await sessionRow())?.archived_at).toBeNull();
      const baseline = (await sessionsEvents(database.db)).length;
      // 重启：新的组合根起在同一个库、同一个仓库根上，对账在迁移之后跑。
      after = await stageSessions(database.db, root);
      const row = await sessionRow();
      expect(row?.archived_at, "对账把它补记成收起").not.toBeNull();
      const headers = { ...HOST, cookie: p.cookie };
      const read = await after.app.request(SESSIONS.session(p.projectId, sandbox.sessionId), {
        headers,
      });
      expect(
        ((await read.json()) as { session: { archivedAt: string } }).session.archivedAt,
      ).not.toBe("");
      const list = await after.app.request(SESSIONS.sessionsOf(p.projectId), { headers });
      const ids = ((await list.json()) as { sessions: Array<{ id: string }> }).sessions.map(
        (session) => session.id,
      );
      expect(ids).not.toContain(sandbox.sessionId);
      // 不发事件（规格明说）：对账前后会话模块的事件一条不多。
      expect(await sessionsEvents(database.db)).toHaveLength(baseline);
      // 再重启一次：已经收起的不动，时刻不改写，还是没有事件。
      await after.sessions.service.shutdown();
      after = await stageSessions(database.db, root);
      expect((await sessionRow())?.archived_at).toBe(row?.archived_at);
      expect(await sessionsEvents(database.db)).toHaveLength(baseline);
    } finally {
      await before.sessions.service.shutdown();
      await after?.sessions.service.shutdown();
    }
  }, 90_000);
});

describe("事件对表（A-67、A-68、A-69）", () => {
  it("六种事件类型、source、subject、键集合、traceId 全对上；正文、路径、凭据不入事件；建会话回滚不带事件", async () => {
    const captured: Array<NodeJS.ProcessEnv> = [];
    const root = await roots.fresh();
    // 真拉起（抄走环境的抄写员套在真拉起器外面）：started 只在代理报就绪时发，挂起的桩永远等不来。
    const app = await stageSessions(database.db, root, {
      launcher: capturingLauncher(captured),
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "alice");
      const baseline = (await sessionsEvents(database.db)).length;

      // 建会话（created）→ 启动（started，person）→ 发消息（sent + redacted）→
      // 交回执（receipt.recorded）→ 停止（stopped，person，带 actorId）。
      const secretText = "别外传 ghp_abcdefghijklmnopqrstuvwxyz012345";
      const createdRes = await request(app, SESSIONS.sessionsOf(projectId), cookie, {
        kind: "main",
      });
      const sessionId = sessionOf(createdRes as never);
      const startedRes = await request(app, SESSIONS.start(projectId, sessionId), cookie, {});
      const messageRes = await request(app, SESSIONS.messages(projectId, sessionId), cookie, {
        text: secretText,
      });
      expect([createdRes.status, startedRes.status, messageRes.status]).toEqual([201, 200, 201]);
      // started 只在代理报就绪时落库（真进程起起来要一拍）：等到 running 再往下走。
      const runningDeadline = performance.now() + 15_000;
      for (;;) {
        const probeRow = await rawSession(database.db, sessionId);
        if (probeRow?.status === "running") break;
        if (performance.now() > runningDeadline) throw new Error("代理没有报就绪");
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      const token = captured[captured.length - 1]?.NEXUS_SESSION_CREDENTIAL ?? "";
      const receiptRes = await app.app.request(SESSIONS.receipts, {
        method: "POST",
        headers: { ...HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          status: "done",
          report: "回执的报告正文也不进事件",
          asks: [{ key: "next", title: "下一步", options: ["继续", "停下"] }],
        }),
      });
      expect(receiptRes.status).toBe(201);
      const receiptSeq = ((await receiptRes.json()) as { receipt?: { seq?: number } }).receipt?.seq;
      const stoppedRes = await request(app, SESSIONS.stop(projectId, sessionId), cookie, {});
      expect(stoppedRes.status).toBe(200);

      // 等这个会话自己的 stopped 事件落库（库里整个文件共用，别的用例的 stopped 不算）。
      const settleDeadline = performance.now() + STOP_GRACE_MS + 10_000;
      for (;;) {
        const stopped = (await sessionsEvents(database.db, "sessions.session.stopped")).at(-1);
        if (stopped?.payload.sessionId === sessionId) break;
        if (performance.now() > settleDeadline) throw new Error("关停的事件没有落库");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      const fresh = (await sessionsEvents(database.db)).slice(baseline);
      const byType = (type: string): Array<(typeof fresh)[number]> =>
        fresh.filter((event) => event.type === type);

      // 逐场景对表（A-67）：类型、source、subject、键集合。
      const expectKeys = (event: (typeof fresh)[number] | undefined, keys: string[]): void => {
        expect(Object.keys(event?.payload ?? {}).sort()).toEqual([...keys].sort());
      };
      const createdEvent = byType("sessions.session.created").at(-1);
      expect(createdEvent?.source).toBe("sessions");
      expect(createdEvent?.subject).toBe(sessionId);
      expect(createdEvent?.trace_id).toBe(createdRes.requestId);
      expectKeys(createdEvent, ["sessionId", "projectId", "kind", "name", "actorId"]);
      expect(createdEvent?.payload).toMatchObject({ projectId, kind: "main" });

      const startedEvent = byType("sessions.session.started").at(-1);
      expect(startedEvent?.subject).toBe(sessionId);
      expect(startedEvent?.trace_id).toBe(startedRes.requestId);
      expectKeys(startedEvent, ["sessionId", "projectId", "kind", "actorId", "cause"]);
      expect(startedEvent?.payload).toMatchObject({ cause: "person" });

      const stoppedEvent = byType("sessions.session.stopped").at(-1);
      expect(stoppedEvent?.subject).toBe(sessionId);
      expect(stoppedEvent?.trace_id).toBe(stoppedRes.requestId);
      expectKeys(stoppedEvent, ["sessionId", "projectId", "reason", "exitCode", "actorId"]);
      expect(stoppedEvent?.payload).toMatchObject({ reason: "person" });

      const sentEvent = byType("sessions.message.sent").at(-1);
      expect(sentEvent?.subject).toBe(sessionId);
      expect(sentEvent?.trace_id).toBe(messageRes.requestId);
      expectKeys(sentEvent, ["sessionId", "seq", "actorId", "attachmentCount", "redacted"]);
      expect(sentEvent?.payload).toMatchObject({ redacted: true, attachmentCount: 0 });

      const redactedEvent = byType("sessions.message.redacted").at(-1);
      expect(redactedEvent?.subject).toBe(sessionId);
      expect(redactedEvent?.trace_id).toBe(messageRes.requestId);
      expectKeys(redactedEvent, ["sessionId", "projectId", "direction", "hits", "actorId"]);
      expect(redactedEvent?.payload).toMatchObject({ direction: "in" });

      const receiptEvent = byType("sessions.receipt.recorded").at(-1);
      expect(receiptEvent?.subject).toBe(sessionId);
      expect(receiptEvent?.trace_id).toBe(receiptRes.headers.get("x-request-id"));
      expectKeys(receiptEvent, [
        "receiptSeq",
        "sessionId",
        "projectId",
        "sandboxId",
        "audience",
        "status",
        "asksCount",
        "emitsCount",
      ]);
      expect(receiptEvent?.payload).toMatchObject({ receiptSeq, asksCount: 1, emitsCount: 0 });

      // A-68：所有新事件序列化后不含正文、不含服务器路径、不含凭据。
      const serialized = JSON.stringify(fresh);
      expect(serialized).not.toContain("ghp_abcdefghijklmnop");
      expect(serialized).not.toContain("长回合的活");
      expect(serialized).not.toContain("回执的报告正文");
      expect(serialized).not.toContain(token);
      expect(leaksPath(serialized, root)).toBe(false);

      // A-69 的建会话场景：仓储在会话行写入之后抛错——行和事件一起回滚。
      // （消息、回执两景并进 A-28、A-62 的文件；沙盒三景归 T-0029。）
      const throwingRepo = repoThatThrowsAfterWrite();
      const rootRb = await roots.fresh();
      const rollback = await stageSessions(database.db, rootRb, {
        launcher: hangingLauncher(),
        repo: throwingRepo,
      });
      try {
        const rb = await projectFor(database.db, rollback, "alice-rb");
        throwingRepo.arm();
        const rbBaseline = (await sessionsEvents(database.db)).length;
        const rowsBefore = (await sessionRows(database.db)).length;
        const failed = await request(rollback, SESSIONS.sessionsOf(rb.projectId), rb.cookie, {
          kind: "main",
        });
        // 记账炸了是应用的 internal_error（2026-11-29，审查 D-02①：连码一起断，红时摊日志）。
        expect(failed.status, dumpWarnings(rollback)).toBe(500);
        expect((failed.body as { error?: { code?: string } }).error?.code).toBe("internal_error");
        expect((await sessionRows(database.db)).length).toBe(rowsBefore);
        expect((await sessionsEvents(database.db)).slice(rbBaseline)).toHaveLength(0);
      } finally {
        await rollback.sessions.service.shutdown();
      }
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 90_000);
});
