import type { DatabaseHandle } from "@nexus/db";
import type { Inspection } from "@nexus/sessions";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import {
  boot,
  call,
  clock,
  createTestDatabase,
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { cannedGit, leaksPath, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers, taskCount, taskRow } from "./testing/queue-stage.ts";
import { blockingInspection } from "./testing/sessions.ts";

/**
 * 多工程批量派单单工程故障隔离与安检分流集成测试：
 * 单工程抛错与 invalid 不中断其余工程、恒拦 422 与 batch.blocked 零正文、
 * 混合不可见/按工程差异拦截 200、默认规则层脱敏 200 与 inspectionRedacted 审计
 * （BD-04、BD-07、BD-08、BD-10，2026-12-07）。
 */

const PASSWORD = "batch-iso-pw-1";
const DISPATCH = "/api/v1/batch-dispatch";

interface BatchResponse {
  batchId: string;
  priority: string;
  dedupeKey: string;
  summary: {
    requested: number;
    created: number;
    deduplicated: number;
    blocked: number;
    notFound: number;
    failed: number;
  };
  results: Array<{
    projectId: string;
    outcome: string;
    task?: Record<string, unknown>;
    inspection?: { hits: Array<{ type: string; count: number }> };
    code?: string;
    message?: string;
    hits?: Array<{ type: string; count: number }>;
  }>;
}

interface StoredEvent {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let rootDir: string;
let stageApp: TestApp;
let aliceId: string;
let aliceCookie: string;

async function eventsByTrace(traceId: string): Promise<StoredEvent[]> {
  const res = await database.db.execute(
    sql`select type, source, subject, payload, trace_id from events where trace_id = ${traceId} order by id`,
  );
  return res.rows as unknown as StoredEvent[];
}

async function batchEvents(type: string): Promise<StoredEvent[]> {
  const res = await database.db.execute(
    sql`select type, source, subject, payload, trace_id from events where source = 'batch-dispatch' and type = ${type} order by id`,
  );
  return res.rows as unknown as StoredEvent[];
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  rootDir = await roots.fresh();
  const time = clock();
  const timers = queueTimers(time);
  stageApp = await boot({
    db: database.db,
    clock: time,
    projectsRoot: rootDir,
    dataDir: rootDir,
    projects: { git: cannedGit() },
    queue: { timers },
  });
  timers.fire();
  await stageApp.queue.dispatcher.whenIdle();

  const alice = await seedUser(database.db, { username: "bdi-alice", password: PASSWORD });
  aliceId = alice.id;
  aliceCookie = (await loginAs(stageApp.app, "bdi-alice", PASSWORD)).cookie;
}, 30_000);

afterAll(async () => {
  await shutdownApp(stageApp, database);
  await roots.removeAll();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('batch-dispatch', 'queue')`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from projects`);
});

describe("单工程失败逐项隔离回报（BD-04、BD-07）", () => {
  it("第 2 个工程抛错（含哨兵路径）与第 3 个工程返回 invalid 均不中断其余工程，响应零路径泄露且错误日志带同 requestId", async () => {
    const p1 = await seedProject(database.db, { slug: "iso-1", createdById: aliceId });
    const p2 = await seedProject(database.db, { slug: "iso-2", createdById: aliceId });
    const p3 = await seedProject(database.db, { slug: "iso-3", createdById: aliceId });
    const p4 = await seedProject(database.db, { slug: "iso-4", createdById: aliceId });
    const time = clock();
    const isolated = await boot({
      db: database.db,
      clock: time,
      projectsRoot: rootDir,
      dataDir: rootDir,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(time) },
      batchDispatch: {
        enqueueInternal: async (enqueueInput) => {
          if (enqueueInput.projectId === p2.id) {
            throw new Error(`单工程故障桩 ${rootDir}/secret-db-detail`);
          }
          if (enqueueInput.projectId === p3.id) {
            return { kind: "invalid", reason: `内部原因 ${rootDir}` };
          }
          return stageApp.queue.service.enqueueInternal(enqueueInput);
        },
      },
    });
    try {
      const reply = await call(isolated.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        requestId: "req-iso-err-1",
        body: { projectIds: [p1.id, p2.id, p3.id, p4.id], text: "隔离测试" },
      });
      expect(reply.status).toBe(200);
      const body = reply.body as BatchResponse;
      expect(body.summary).toEqual({
        requested: 4,
        created: 2,
        deduplicated: 0,
        blocked: 0,
        notFound: 0,
        failed: 2,
      });
      expect(body.results.map((r) => [r.projectId, r.outcome])).toEqual([
        [p1.id, "created"],
        [p2.id, "failed"],
        [p3.id, "failed"],
        [p4.id, "created"],
      ]);
      expect(body.results[1]).toMatchObject({
        projectId: p2.id,
        outcome: "failed",
        code: "internal_error",
      });
      expect(body.results[2]).toMatchObject({
        projectId: p3.id,
        outcome: "failed",
        code: "invalid_request",
      });
      expect(leaksPath(JSON.stringify(body), rootDir)).toBe(false);
      expect(JSON.stringify(body)).not.toContain("secret-db-detail");

      expect(await taskRow(database.db, String(body.results[0]?.task?.id))).toBeDefined();
      expect(await taskRow(database.db, String(body.results[3]?.task?.id))).toBeDefined();

      const errLine = isolated.log
        .entries()
        .find((entry) => entry.requestId === "req-iso-err-1" && entry.projectId === p2.id);
      expect(errLine).toBeDefined();
      expect(errLine?.err).toBeDefined();
    } finally {
      await shutdownApp(isolated, { close: async () => undefined });
    }
  });
});

describe("安检全量拦截 422、部分拦截 200 与脱敏放行 200（BD-08、BD-10）", () => {
  it("恒拦桩对 2 可见工程回 422 batch_dispatch_text_blocked、零入队并发 batch.blocked（零 text）；混合不可见回 200", async () => {
    const p1 = await seedProject(database.db, { slug: "blk-1", createdById: aliceId });
    const p2 = await seedProject(database.db, { slug: "blk-2", createdById: aliceId });
    const time = clock();
    const blockedApp = await boot({
      db: database.db,
      clock: time,
      projectsRoot: rootDir,
      dataDir: rootDir,
      projects: { git: cannedGit() },
      sessions: { inspect: blockingInspection },
      queue: { timers: queueTimers(time) },
    });
    try {
      const before = await taskCount(database.db);
      const allBlocked = await call(blockedApp.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        requestId: "req-all-blk-1",
        body: { projectIds: [p1.id, p2.id], text: "SECRET-BODY-BLOCKED-77" },
      });
      expect(allBlocked.status).toBe(422);
      expect(allBlocked.error?.code).toBe("batch_dispatch_text_blocked");
      expect(allBlocked.error?.details).toEqual({ hits: [{ type: "everything", count: 1 }] });
      expect(await taskCount(database.db)).toBe(before);

      const blkEvs = await batchEvents("batch-dispatch.batch.blocked");
      expect(blkEvs).toHaveLength(1);
      expect(blkEvs[0]).toMatchObject({
        source: "batch-dispatch",
        trace_id: "req-all-blk-1",
        payload: {
          actorId: aliceId,
          priority: "low",
          requestedCount: 2,
          hits: [{ type: "everything", count: 1 }],
        },
      });
      expect(JSON.stringify(blkEvs[0]?.payload)).not.toContain("SECRET-BODY-BLOCKED-77");

      const ghost = randomUUID();
      const mixed = await call(blockedApp.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        body: { projectIds: [p1.id, ghost], text: "混合拦截" },
      });
      expect(mixed.status).toBe(200);
      expect((mixed.body as BatchResponse).summary).toEqual({
        requested: 2,
        created: 0,
        deduplicated: 0,
        blocked: 1,
        notFound: 1,
        failed: 0,
      });
      expect((mixed.body as BatchResponse).results[0]).toMatchObject({
        projectId: p1.id,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        hits: [{ type: "everything", count: 1 }],
      });
    } finally {
      await shutdownApp(blockedApp, { close: async () => undefined });
    }
  });

  it("按工程差异拦截桩回 200（A created、B blocked）；默认规则层脱敏落库脱敏版并回 inspection.hits 且标 inspectionRedacted=true", async () => {
    const pA = await seedProject(database.db, { slug: "diff-a", createdById: aliceId });
    const pB = await seedProject(database.db, { slug: "diff-b", createdById: aliceId });
    const perProjectInspect: Inspection = (text, _dir, projectId) => {
      if (projectId === pB.id) {
        return { text, hits: [{ type: "project_policy", count: 2 }], verdict: "blocked" };
      }
      return { text, hits: [], verdict: "passed" };
    };
    const time = clock();
    const diffApp = await boot({
      db: database.db,
      clock: time,
      projectsRoot: rootDir,
      dataDir: rootDir,
      projects: { git: cannedGit() },
      sessions: { inspect: perProjectInspect },
      queue: { timers: queueTimers(time) },
    });
    try {
      const reply = await call(diffApp.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        body: { projectIds: [pA.id, pB.id], text: "按工程差异检查" },
      });
      expect(reply.status).toBe(200);
      const body = reply.body as BatchResponse;
      expect(body.summary).toEqual({
        requested: 2,
        created: 1,
        deduplicated: 0,
        blocked: 1,
        notFound: 0,
        failed: 0,
      });
      expect(body.results[0]?.outcome).toBe("created");
      expect(body.results[1]).toMatchObject({
        projectId: pB.id,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        hits: [{ type: "project_policy", count: 2 }],
      });
    } finally {
      await shutdownApp(diffApp, { close: async () => undefined });
    }

    const mockToken = "ghp_abcdefghijklmnopqrstuvwxyz012345";
    const redacted = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      requestId: "req-redact-1",
      body: { projectIds: [pA.id], text: `排查 ${mockToken} 失效` },
    });
    expect(redacted.status).toBe(200);
    const redBody = redacted.body as BatchResponse;
    expect(redBody.results[0]?.outcome).toBe("created");
    expect(redBody.results[0]?.inspection).toEqual({ hits: [{ type: "github-token", count: 1 }] });
    expect(JSON.stringify(redBody)).not.toContain(mockToken);
    expect((await taskRow(database.db, String(redBody.results[0]?.task?.id)))?.text).toBe(
      "排查 [REDACTED:github-token] 失效",
    );

    const redEvs = await eventsByTrace("req-redact-1");
    const submitted = redEvs.find((e) => e.type === "batch-dispatch.batch.submitted");
    expect(submitted?.payload.inspectionRedacted).toBe(true);
    expect(JSON.stringify(submitted?.payload)).not.toContain(mockToken);
  });
});
