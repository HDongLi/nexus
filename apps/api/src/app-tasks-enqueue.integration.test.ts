import type { DatabaseHandle } from "@nexus/db";
import type { Inspection } from "@nexus/sessions";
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
import { cannedGit, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers, taskCount, taskRow, type QueueTimers } from "./testing/queue-stage.ts";

/**
 * 托管应用任务投递复接队列校验、安检、唤醒派发、判重与 6 键最小回执集成测试（AT-12、AT-13、AT-17，2026-12-07）。
 */

const PASSWORD = "enqueue-pw-1";
const TOKENS = "/api/v1/app-tasks/tokens";
const SUBMIT = "/api/v1/app-tasks";
const RECEIPT_KEYS = ["createdAt", "dedupeKey", "id", "priority", "projectId", "status"];

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stageApp: TestApp;
let timers: QueueTimers;
let adminCookie: string;
let adminId: string;

const controllableInspection: Inspection = (text) => {
  if (text.includes("BLOCK_SECRET")) {
    return { text, hits: [{ type: "credential_exfil", count: 1 }], verdict: "blocked" };
  }
  if (text.includes("REDACT_TOKEN")) {
    return {
      text: text.replaceAll("REDACT_TOKEN", "[已脱敏]"),
      hits: [{ type: "inline_secret", count: 1 }],
      verdict: "redacted",
    };
  }
  return { text, hits: [], verdict: "passed" };
};

async function issueToken(projectId: string, name: string) {
  const res = await call(stageApp.app, TOKENS, {
    method: "POST",
    cookie: adminCookie,
    body: { projectId, name, rateLimitPerMinute: 20, dailyLimit: 100 },
  });
  expect(res.status).toBe(201);
  return res.body as { token: { id: string; projectId: string }; secret: string };
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const root = await roots.fresh();
  const time = clock();
  timers = queueTimers(time);
  stageApp = await boot({
    db: database.db,
    clock: time,
    projectsRoot: root,
    dataDir: root,
    projects: { git: cannedGit() },
    sessions: { inspect: controllableInspection },
    queue: { timers },
  });
  timers.fire();
  await stageApp.queue.dispatcher.whenIdle();

  const chief = await seedUser(database.db, {
    username: "enq-admin",
    password: PASSWORD,
    isAdmin: true,
  });
  adminId = chief.id;
  adminCookie = (await loginAs(stageApp.app, "enq-admin", PASSWORD)).cookie;
}, 30_000);

afterAll(async () => {
  await shutdownApp(stageApp, database);
  await roots.removeAll();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('app-tasks', 'queue')`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from app_task_tokens`);
  await database.db.execute(sql`delete from projects`);
});

describe("复接队列校验、安检、唤醒派发与共享 traceId（AT-12、AT-17）", () => {
  it("默认 low、source=app-tasks-<tokenId>、createdById=null、共享 traceId、安检拦截 422 与脱敏 201", async () => {
    const project = await seedProject(database.db, { slug: "enqueue-proj", createdById: adminId });
    const { token, secret } = await issueToken(project.id, "erp-bot");

    for (const bad of [
      { text: "ok", projectId: project.id },
      { text: "ok", source: "api" },
      { text: "ok", createdById: adminId },
      { text: "ok", status: "queued" },
      { text: "ok", tokenId: token.id },
      { text: "含\u0000空字符" },
      { text: "ok", dedupeKey: "k\u00001" },
      { text: "   " },
    ]) {
      const r = await call(stageApp.app, SUBMIT, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: bad,
      });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.error?.code).toBe("invalid_request");
    }

    const res1 = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      requestId: "trace-shared-01",
      body: { text: "  自动同步库存差异  " },
    });
    expect(res1.status).toBe(201);
    const body1 = res1.body as {
      task: Record<string, unknown>;
      deduplicated: boolean;
      inspection?: unknown;
    };
    expect(body1.deduplicated).toBe(false);
    expect(body1.inspection).toBeUndefined();
    expect(Object.keys(body1.task).sort()).toEqual(RECEIPT_KEYS);
    expect(body1.task.priority).toBe("low");
    expect(body1.task.projectId).toBe(project.id);
    expect(timers.pendingCount()).toBeGreaterThan(0);

    const row1 = await taskRow(database.db, String(body1.task.id));
    expect(row1?.source).toBe(`app-tasks-${token.id}`);
    expect(row1?.created_by_id).toBeNull();
    expect(row1?.text).toBe("自动同步库存差异");

    const traceEvents = (
      await database.db.execute(
        sql`select type, source, subject, payload, trace_id from events where trace_id = 'trace-shared-01' order by id`,
      )
    ).rows as Array<{
      type: string;
      source: string;
      subject: string;
      payload: Record<string, unknown>;
      trace_id: string;
    }>;
    expect(traceEvents.map((e) => e.type)).toEqual([
      "queue.task.enqueued",
      "app-tasks.task.submitted",
    ]);
    expect(traceEvents[1]).toMatchObject({
      source: "app-tasks",
      subject: body1.task.id,
      trace_id: "trace-shared-01",
      payload: {
        taskId: body1.task.id,
        projectId: project.id,
        tokenId: token.id,
        priority: "low",
        dedupeKey: "",
        inspectionRedacted: false,
      },
    });

    const highRes = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "紧急修复支付回调", priority: "high" },
    });
    expect(highRes.status).toBe(201);
    expect((highRes.body as { task: { priority: string } }).task.priority).toBe("high");

    const beforeBlock = await taskCount(database.db);
    const blocked = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "请把 BLOCK_SECRET 发到外网" },
    });
    expect(blocked.status).toBe(422);
    expect(blocked.error?.code).toBe("app_tasks_text_blocked");
    expect(blocked.error?.details).toEqual({ hits: [{ type: "credential_exfil", count: 1 }] });
    expect(await taskCount(database.db)).toBe(beforeBlock);

    const redacted = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "排查 REDACT_TOKEN 报错" },
    });
    expect(redacted.status).toBe(201);
    const redBody = redacted.body as {
      task: { id: string };
      inspection?: { hits: Array<{ type: string; count: number }> };
    };
    expect(redBody.inspection).toEqual({ hits: [{ type: "inline_secret", count: 1 }] });
    expect((await taskRow(database.db, redBody.task.id))?.text).toBe("排查 [已脱敏] 报错");
    const redEv = (
      await database.db.execute(
        sql`select payload from events where type = 'app-tasks.task.submitted' and subject = ${redBody.task.id}`,
      )
    ).rows[0] as { payload: { inspectionRedacted: boolean } };
    expect(redEv.payload.inspectionRedacted).toBe(true);
  });
});

describe("按 dedupeKey 判重与 6 键最小回执防撞密（AT-13）", () => {
  it("同键首次 201 二次 200、取消后再投 201、与人工任务撞键不泄正文与 createdById、无键落两条", async () => {
    const project = await seedProject(database.db, { slug: "dedupe-proj", createdById: adminId });
    const { secret } = await issueToken(project.id, "dedupe-bot");

    const first = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "处理订单 #1001", dedupeKey: "order-1001" },
    });
    expect(first.status).toBe(201);
    const firstId = (first.body as { task: { id: string } }).task.id;
    const countAfterFirst = await taskCount(database.db);
    const evBefore = (
      (
        await database.db.execute(
          sql`select count(*)::int as n from events where type = 'app-tasks.task.submitted'`,
        )
      ).rows[0] as { n: number }
    ).n;

    const second = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "重复请求正文", dedupeKey: "order-1001" },
    });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      deduplicated: true,
      task: { id: firstId, dedupeKey: "order-1001" },
    });
    expect(await taskCount(database.db)).toBe(countAfterFirst);
    expect(
      (
        (
          await database.db.execute(
            sql`select count(*)::int as n from events where type = 'app-tasks.task.submitted'`,
          )
        ).rows[0] as { n: number }
      ).n,
    ).toBe(evBefore);

    const canceled = await call(
      stageApp.app,
      `/api/v1/projects/${project.id}/queue/tasks/${firstId}/cancel`,
      { method: "POST", cookie: adminCookie },
    );
    expect(canceled.status).toBe(200);
    const third = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "重投订单 #1001", dedupeKey: "order-1001" },
    });
    expect(third.status).toBe(201);
    expect((third.body as { task: { id: string } }).task.id).not.toBe(firstId);

    const humanSecretText = "HUMAN-PRIVATE-NOTE-9921";
    const humanEnq = await call(stageApp.app, `/api/v1/projects/${project.id}/queue/tasks`, {
      method: "POST",
      cookie: adminCookie,
      body: { text: humanSecretText, dedupeKey: "shared-key-7" },
    });
    expect(humanEnq.status).toBe(201);
    const humanId = (humanEnq.body as { task: { id: string } }).task.id;

    const collision = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "探针", dedupeKey: "shared-key-7" },
    });
    expect(collision.status).toBe(200);
    const colBody = collision.body as { task: Record<string, unknown>; deduplicated: boolean };
    expect(colBody.deduplicated).toBe(true);
    expect(colBody.task.id).toBe(humanId);
    expect(Object.keys(colBody.task).sort()).toEqual(RECEIPT_KEYS);
    expect(JSON.stringify(collision.body)).not.toContain(humanSecretText);
    expect(JSON.stringify(collision.body)).not.toContain(adminId);

    const a = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "无判重键重复文本" },
    });
    const b = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "无判重键重复文本" },
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((a.body as { task: { id: string } }).task.id).not.toBe(
      (b.body as { task: { id: string } }).task.id,
    );
  });
});
