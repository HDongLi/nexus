import type { DatabaseHandle } from "@nexus/db";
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
import { seedGroup } from "./testing/people.ts";
import { cannedGit, leaksPath, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers, taskCount, taskRow, type QueueTimers } from "./testing/queue-stage.ts";

/**
 * 多工程批量派单入队核心集成测试：逐工程可见性防存在性探测、独立事务入队、
 * 缺省 low 优先级与共享 traceId、按工程独立幂等判重键（BD-04..BD-06、BD-09、BD-10，2026-12-07）。
 */

const PASSWORD = "batch-enqueue-pw-1";
const DISPATCH = "/api/v1/batch-dispatch";
const SUMMARY_TASK_KEYS = [
  "createdAt",
  "dedupeKey",
  "id",
  "priority",
  "projectId",
  "source",
  "status",
];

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
    code?: string;
    message?: string;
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
let timers: QueueTimers;
let aliceId: string;
let aliceCookie: string;
let bobId: string;
let bobCookie: string;
let adminCookie: string;

async function eventsByTrace(traceId: string): Promise<StoredEvent[]> {
  const res = await database.db.execute(
    sql`select type, source, subject, payload, trace_id from events where trace_id = ${traceId} order by id`,
  );
  return res.rows as unknown as StoredEvent[];
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  rootDir = await roots.fresh();
  const time = clock();
  timers = queueTimers(time);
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

  const alice = await seedUser(database.db, { username: "bde-alice", password: PASSWORD });
  const bob = await seedUser(database.db, { username: "bde-bob", password: PASSWORD });
  await seedUser(database.db, { username: "bde-admin", password: PASSWORD, isAdmin: true });
  aliceId = alice.id;
  bobId = bob.id;
  aliceCookie = (await loginAs(stageApp.app, "bde-alice", PASSWORD)).cookie;
  bobCookie = (await loginAs(stageApp.app, "bde-bob", PASSWORD)).cookie;
  adminCookie = (await loginAs(stageApp.app, "bde-admin", PASSWORD)).cookie;
}, 30_000);

afterAll(async () => {
  await shutdownApp(stageApp, database);
  await roots.removeAll();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('batch-dispatch', 'queue')`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from project_groups`);
  await database.db.execute(sql`delete from identity_group_members`);
  await database.db.execute(sql`delete from identity_groups`);
  await database.db.execute(sql`delete from projects`);
});

describe("逐工程可见性隔离、独立入队、缺省 low 与共享 traceId（BD-04..BD-06、BD-10）", () => {
  it("混合可见/私有/不存在回 200 且不可见与不存在逐字同形；全不可见回 200 且队列零入队", async () => {
    const bobProj = await seedProject(database.db, { slug: "bob-vis", createdById: bobId });
    const alicePriv = await seedProject(database.db, { slug: "alice-priv", createdById: aliceId });
    const ghostId = randomUUID();
    const secretNote = "BODY-DO-NOT-ECHO-8812";

    const reply = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: bobCookie,
      requestId: "trace-vis-1",
      body: { projectIds: [bobProj.id, alicePriv.id, ghostId], text: `  ${secretNote}  ` },
    });
    expect(reply.status).toBe(200);
    const body = reply.body as BatchResponse;
    expect(body.priority).toBe("low");
    expect(body.dedupeKey).toBe("");
    expect(body.summary).toEqual({
      requested: 3,
      created: 1,
      deduplicated: 0,
      blocked: 0,
      notFound: 2,
      failed: 0,
    });

    const [first, second, third] = body.results;
    expect(first?.projectId).toBe(bobProj.id);
    expect(first?.outcome).toBe("created");
    expect(Object.keys(first?.task ?? {}).sort()).toEqual(SUMMARY_TASK_KEYS);
    expect(first?.task).toMatchObject({
      projectId: bobProj.id,
      status: "queued",
      priority: "low",
      source: "batch-dispatch",
      dedupeKey: "",
    });
    // 不可见与不存在逐字完全同形（BD-05）
    expect(second).toEqual({
      projectId: alicePriv.id,
      outcome: "not_found",
      code: "not_found",
      message: "没有这个工程",
    });
    expect({ outcome: second?.outcome, code: second?.code, message: second?.message }).toEqual({
      outcome: third?.outcome,
      code: third?.code,
      message: third?.message,
    });
    expect(JSON.stringify(body)).not.toContain(secretNote);
    expect(leaksPath(JSON.stringify(body), rootDir)).toBe(false);

    const row = await taskRow(database.db, String(first?.task?.id));
    expect(row).toMatchObject({
      project_id: bobProj.id,
      text: secretNote,
      priority: "low",
      source: "batch-dispatch",
      created_by_id: bobId,
    });

    const before = await taskCount(database.db);
    const allMiss = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: bobCookie,
      body: { projectIds: [alicePriv.id, ghostId], text: "全不可见" },
    });
    expect(allMiss.status).toBe(200);
    expect((allMiss.body as BatchResponse).summary).toEqual({
      requested: 2,
      created: 0,
      deduplicated: 0,
      blocked: 0,
      notFound: 2,
      failed: 0,
    });
    expect(await taskCount(database.db)).toBe(before);
  });

  it("3 工程批量派单（含组授权与管理员）各自独立入队、唤醒派发器并与 batch.submitted 共享 traceId", async () => {
    const p1 = await seedProject(database.db, { slug: "tri-1", createdById: aliceId });
    const p2 = await seedProject(database.db, { slug: "tri-2", createdById: aliceId });
    const p3 = await seedProject(database.db, { slug: "tri-3", createdById: bobId });
    const group = await seedGroup(database.db, {
      name: "shared-team",
      memberIds: [aliceId, bobId],
    });
    await database.db.execute(
      sql`insert into project_groups (project_id, group_id) values (${p3.id}, ${group.id})`,
    );

    const reply = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      requestId: "trace-tri-1",
      body: { projectIds: [p1.id, p2.id, p3.id], text: "统一升级配置" },
    });
    expect(reply.status).toBe(200);
    const body = reply.body as BatchResponse;
    expect(body.summary).toEqual({
      requested: 3,
      created: 3,
      deduplicated: 0,
      blocked: 0,
      notFound: 0,
      failed: 0,
    });
    expect(timers.pendingCount()).toBeGreaterThan(0);

    for (const item of body.results) {
      const row = await taskRow(database.db, String(item.task?.id));
      expect(row).toMatchObject({
        priority: "low",
        source: "batch-dispatch",
        created_by_id: aliceId,
        status: "queued",
      });
    }

    // 2026-12-11 兼容下游因果追溯观察者：T-0120 接入 stalker 异步游标消费者后会继承同一 traceId 追加 stalker.* 步进事件，此处限定断言 queue.* 与 batch-dispatch.* 上游业务事件序列。
    const traceEvs = (await eventsByTrace("trace-tri-1")).filter(
      (e) => e.type.startsWith("queue.") || e.type.startsWith("batch-dispatch."),
    );
    expect(traceEvs.map((e) => e.type)).toEqual([
      "queue.task.enqueued",
      "queue.task.enqueued",
      "queue.task.enqueued",
      "batch-dispatch.batch.submitted",
    ]);
    const submitted = traceEvs[3]!;
    expect(submitted).toMatchObject({
      source: "batch-dispatch",
      subject: body.batchId,
      trace_id: "trace-tri-1",
      payload: {
        batchId: body.batchId,
        actorId: aliceId,
        priority: "low",
        dedupeKey: "",
        requestedCount: 3,
        createdCount: 3,
        deduplicatedCount: 0,
        blockedCount: 0,
        notFoundCount: 0,
        failedCount: 0,
        inspectionRedacted: false,
      },
    });
    expect(JSON.stringify(submitted.payload)).not.toContain("统一升级配置");

    const highReply = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: adminCookie,
      body: { projectIds: [p1.id, p3.id], text: "高优同步", priority: "high" },
    });
    expect(highReply.status).toBe(200);
    expect((highReply.body as BatchResponse).priority).toBe("high");
    for (const item of (highReply.body as BatchResponse).results) {
      expect((await taskRow(database.db, String(item.task?.id)))?.priority).toBe("high");
    }
  });
});

describe("按工程独立的幂等判重键（BD-09）", () => {
  it("同 dedupeKey 首次全 created、扩批重发旧项 deduplicated 新项 created、取消后重发新 created；无键每次新建", async () => {
    const p1 = await seedProject(database.db, { slug: "ded-1", createdById: aliceId });
    const p2 = await seedProject(database.db, { slug: "ded-2", createdById: aliceId });
    const p3 = await seedProject(database.db, { slug: "ded-3", createdById: aliceId });

    const first = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      body: { projectIds: [p1.id, p2.id], text: "例行巡检", dedupeKey: "chore-01" },
    });
    expect(first.status).toBe(200);
    const firstBody = first.body as BatchResponse;
    expect(firstBody.dedupeKey).toBe("chore-01");
    expect(firstBody.summary).toEqual({
      requested: 2,
      created: 2,
      deduplicated: 0,
      blocked: 0,
      notFound: 0,
      failed: 0,
    });
    const t1Id = String(firstBody.results[0]?.task?.id);
    const t2Id = String(firstBody.results[1]?.task?.id);
    expect(t1Id).not.toBe(t2Id);

    const second = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      requestId: "trace-dedupe-2",
      body: { projectIds: [p1.id, p2.id, p3.id], text: "例行巡检重试", dedupeKey: "chore-01" },
    });
    expect(second.status).toBe(200);
    const secondBody = second.body as BatchResponse;
    expect(secondBody.summary).toEqual({
      requested: 3,
      created: 1,
      deduplicated: 2,
      blocked: 0,
      notFound: 0,
      failed: 0,
    });
    expect(secondBody.results[0]).toMatchObject({ outcome: "deduplicated", task: { id: t1Id } });
    expect(secondBody.results[1]).toMatchObject({ outcome: "deduplicated", task: { id: t2Id } });
    expect(secondBody.results[2]?.outcome).toBe("created");
    expect(await taskCount(database.db)).toBe(3);

    // 2026-12-11 同上：限定 queue.* 与 batch-dispatch.* 上游事件，消除慢机器上 stalker.* 异步追加的竞态。
    const trace2 = (await eventsByTrace("trace-dedupe-2")).filter(
      (e) => e.type.startsWith("queue.") || e.type.startsWith("batch-dispatch."),
    );
    expect(trace2.map((e) => e.type)).toEqual([
      "queue.task.enqueued",
      "batch-dispatch.batch.submitted",
    ]);

    const cancelRes = await call(
      stageApp.app,
      `/api/v1/projects/${p1.id}/queue/tasks/${t1Id}/cancel`,
      { method: "POST", cookie: aliceCookie },
    );
    expect(cancelRes.status).toBe(200);

    const third = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      body: { projectIds: [p1.id, p2.id], text: "取消后重派", dedupeKey: "chore-01" },
    });
    expect(third.status).toBe(200);
    const thirdBody = third.body as BatchResponse;
    expect(thirdBody.results[0]?.outcome).toBe("created");
    expect(String(thirdBody.results[0]?.task?.id)).not.toBe(t1Id);
    expect(thirdBody.results[1]).toMatchObject({ outcome: "deduplicated", task: { id: t2Id } });

    const plain1 = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      body: { projectIds: [p1.id], text: "无判重键" },
    });
    const plain2 = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      body: { projectIds: [p1.id], text: "无判重键" },
    });
    expect((plain1.body as BatchResponse).results[0]?.outcome).toBe("created");
    expect((plain2.body as BatchResponse).results[0]?.outcome).toBe("created");
    expect((plain1.body as BatchResponse).results[0]?.task?.id).not.toBe(
      (plain2.body as BatchResponse).results[0]?.task?.id,
    );
  });
});
