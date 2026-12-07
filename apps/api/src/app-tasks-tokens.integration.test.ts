import type { DatabaseHandle, Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import {
  boot,
  call,
  clock,
  createTestDatabase,
  DAY_MS,
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { cannedGit, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";

/**
 * 托管应用任务投递令牌生命周期、审计事件与删工程级联集成测试（AT-05..AT-08、AT-17，2026-12-07）。
 */

const PASSWORD = "app-tasks-tokens-pw-1";
const TOKENS = "/api/v1/app-tasks/tokens";
const TOKEN = (id: string): string => `${TOKENS}/${id}`;
const ROTATE = (id: string): string => `${TOKEN(id)}/rotate`;
const SUBMIT = "/api/v1/app-tasks";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stageApp: TestApp;
let adminCookie: string;
let adminId: string;

async function appTaskEvents(db: Db, type?: string) {
  const rows = await db.execute(
    type === undefined
      ? sql`select type, source, subject, payload, trace_id from events where source = 'app-tasks' order by id`
      : sql`select type, source, subject, payload, trace_id from events where source = 'app-tasks' and type = ${type} order by id`,
  );
  return rows.rows as Array<{
    type: string;
    source: string;
    subject: string | null;
    payload: Record<string, unknown>;
    trace_id: string | null;
  }>;
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const root = await roots.fresh();
  const time = clock();
  stageApp = await boot({
    db: database.db,
    clock: time,
    projectsRoot: root,
    dataDir: root,
    projects: { git: cannedGit() },
    queue: { timers: queueTimers(time) },
  });
  const chief = await seedUser(database.db, {
    username: "att-admin",
    password: PASSWORD,
    isAdmin: true,
  });
  adminId = chief.id;
  adminCookie = (await loginAs(stageApp.app, "att-admin", PASSWORD)).cookie;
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

describe("签发、清单过滤、局部更新与重名约束（AT-05、AT-06、AT-17）", () => {
  it("签发明文仅回一次、不区分大小写重名 409、跨工程允许同名、null 保留不限、原值重发不发事件", async () => {
    const p1 = await seedProject(database.db, { slug: "proj-one", createdById: adminId });
    const p2 = await seedProject(database.db, { slug: "proj-two", createdById: adminId });

    const missingProj = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: randomUUID(), name: "ghost" },
    });
    expect(missingProj.status).toBe(404);
    expect(missingProj.error?.code).toBe("not_found");

    const c1 = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      requestId: "req-create-1",
      body: { projectId: p1.id, name: "  Order-Hook  " },
    });
    expect(c1.status).toBe(201);
    const issued1 = c1.body as {
      token: {
        id: string;
        projectId: string;
        name: string;
        tokenPrefix: string;
        rateLimitPerMinute: number | null;
        dailyLimit: number | null;
        usedToday: number;
        lastUsedAt: string | null;
        createdById: string | null;
        updatedAt: string;
      };
      secret: string;
    };
    expect(issued1.secret).toMatch(/^nx_task_[A-Za-z0-9_-]{43}$/);
    expect(issued1.token).toMatchObject({
      projectId: p1.id,
      name: "Order-Hook",
      tokenPrefix: issued1.secret.slice(0, 14),
      rateLimitPerMinute: 10,
      dailyLimit: 100,
      usedToday: 0,
      lastUsedAt: null,
      createdById: adminId,
    });
    expect((await appTaskEvents(database.db, "app-tasks.token.created")).at(-1)).toMatchObject({
      subject: issued1.token.id,
      trace_id: "req-create-1",
    });

    const dup = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: p1.id, name: "order-hook" },
    });
    expect(dup.status).toBe(409);
    expect(dup.error?.code).toBe("app_tasks_token_name_taken");

    stageApp.clock.tick(1000);
    const c2 = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: p2.id, name: "Order-Hook", rateLimitPerMinute: null, dailyLimit: null },
    });
    expect(c2.status).toBe(201);
    const c2Token = (
      c2.body as { token: { id: string; rateLimitPerMinute: null; dailyLimit: null } }
    ).token;
    expect(c2Token).toMatchObject({ rateLimitPerMinute: null, dailyLimit: null });

    const allList = await call(stageApp.app, TOKENS, { cookie: adminCookie });
    expect(allList.status).toBe(200);
    expect(JSON.stringify(allList.body)).not.toContain(issued1.secret);
    // 清单按 createdAt 降序（c2 晚 1 秒建，排在前面）
    expect((allList.body as { tokens: Array<{ id: string }> }).tokens.map((t) => t.id)).toEqual([
      c2Token.id,
      issued1.token.id,
    ]);
    const filtered = await call(stageApp.app, `${TOKENS}?projectId=${p1.id}`, {
      cookie: adminCookie,
    });
    expect((filtered.body as { tokens: Array<{ id: string }> }).tokens.map((t) => t.id)).toEqual([
      issued1.token.id,
    ]);
    const dbDump = JSON.stringify(
      (await database.db.execute(sql`select * from app_task_tokens`)).rows,
    );
    expect(dbDump).not.toContain(issued1.secret);

    const beforePatch = (await appTaskEvents(database.db, "app-tasks.token.updated")).length;
    stageApp.clock.tick(5000);
    const noop = await call(stageApp.app, TOKEN(issued1.token.id), {
      method: "PATCH",
      cookie: adminCookie,
      body: { name: "Order-Hook", rateLimitPerMinute: 10 },
    });
    expect(noop.status).toBe(200);
    expect((noop.body as { token: { updatedAt: string } }).token.updatedAt).toBe(
      issued1.token.updatedAt,
    );
    expect((await appTaskEvents(database.db, "app-tasks.token.updated")).length).toBe(beforePatch);

    const patched = await call(stageApp.app, TOKEN(issued1.token.id), {
      method: "PATCH",
      cookie: adminCookie,
      requestId: "req-patch-1",
      body: { name: "order-hook", dailyLimit: 250 },
    });
    expect(patched.status).toBe(200);
    expect((await appTaskEvents(database.db, "app-tasks.token.updated")).at(-1)).toMatchObject({
      subject: issued1.token.id,
      trace_id: "req-patch-1",
      payload: {
        tokenId: issued1.token.id,
        projectId: p1.id,
        actorId: adminId,
        changes: {
          name: { from: "Order-Hook", to: "order-hook" },
          dailyLimit: { from: 100, to: 250 },
        },
      },
    });

    const other = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: p1.id, name: "second-hook" },
    });
    const otherId = (other.body as { token: { id: string } }).token.id;
    const collide = await call(stageApp.app, TOKEN(otherId), {
      method: "PATCH",
      cookie: adminCookie,
      body: { name: "ORDER-HOOK" },
    });
    expect(collide.status).toBe(409);
    expect(collide.error?.code).toBe("app_tasks_token_name_taken");
  });
});

describe("轮换、吊销、跨日折算与删工程级联（AT-06..AT-08、AT-17）", () => {
  it("轮换旧密文立 401 且计数连续、跨日 usedToday 归 0、吊销保留历史任务、删工程自动级联清理", async () => {
    const p1 = await seedProject(database.db, { slug: "rotate-proj", createdById: adminId });
    const issued = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: p1.id, name: "ci-bot", dailyLimit: 5 },
    });
    const { token, secret: oldSecret } = issued.body as { token: { id: string }; secret: string };

    const sub1 = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${oldSecret}` },
      body: { text: "首次投递" },
    });
    expect(sub1.status).toBe(201);
    const firstTaskId = (sub1.body as { task: { id: string } }).task.id;

    const rotated = await call(stageApp.app, ROTATE(token.id), {
      method: "POST",
      cookie: adminCookie,
      requestId: "req-rotate-1",
    });
    expect(rotated.status).toBe(200);
    const { token: rotMeta, secret: newSecret } = rotated.body as {
      token: { id: string; usedToday: number; tokenPrefix: string };
      secret: string;
    };
    expect(rotMeta.id).toBe(token.id);
    expect(rotMeta.usedToday).toBe(1);
    expect(newSecret).not.toBe(oldSecret);
    expect((await appTaskEvents(database.db, "app-tasks.token.rotated")).at(-1)).toMatchObject({
      subject: token.id,
      trace_id: "req-rotate-1",
    });

    const oldTry = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${oldSecret}` },
      body: { text: "旧密文" },
    });
    expect(oldTry.status).toBe(401);
    expect(oldTry.error?.code).toBe("app_tasks_token_invalid");

    const sub2 = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${newSecret}` },
      body: { text: "新密文投递" },
    });
    expect(sub2.status).toBe(201);
    const secondTaskId = (sub2.body as { task: { id: string } }).task.id;
    const rows = (
      await database.db.execute(
        sql`select id, source from queue_tasks where id in (${firstTaskId}, ${secondTaskId})`,
      )
    ).rows as Array<{ id: string; source: string }>;
    expect(rows.every((r) => r.source === `app-tasks-${token.id}`)).toBe(true);

    stageApp.clock.tick(DAY_MS);
    const nextDayList = await call(stageApp.app, `${TOKENS}?projectId=${p1.id}`, {
      cookie: adminCookie,
    });
    expect(
      (nextDayList.body as { tokens: Array<{ usedToday: number }> }).tokens[0]?.usedToday,
    ).toBe(0);

    const revoked = await call(stageApp.app, TOKEN(token.id), {
      method: "DELETE",
      cookie: adminCookie,
      requestId: "req-revoke-1",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ ok: true });
    expect((await appTaskEvents(database.db, "app-tasks.token.revoked")).at(-1)).toMatchObject({
      subject: token.id,
      trace_id: "req-revoke-1",
    });
    expect(
      (
        await call(stageApp.app, SUBMIT, {
          method: "POST",
          headers: { authorization: `Bearer ${newSecret}` },
          body: { text: "吊销后投递" },
        })
      ).status,
    ).toBe(401);
    const kept = await database.db.execute(sql`select count(*)::int as n from queue_tasks`);
    expect((kept.rows[0] as { n: number }).n).toBe(2);

    const reissued = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: p1.id, name: "ci-bot" },
    });
    expect(reissued.status).toBe(201);
    const cascadeSecret = (reissued.body as { secret: string }).secret;

    await database.db.execute(sql`delete from queue_tasks where project_id = ${p1.id}`);
    const delProj = await call(stageApp.app, `/api/v1/projects/${p1.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(delProj.status).toBe(200);
    const left = await database.db.execute(
      sql`select count(*)::int as n from app_task_tokens where project_id = ${p1.id}`,
    );
    expect((left.rows[0] as { n: number }).n).toBe(0);
    expect(
      (
        await call(stageApp.app, SUBMIT, {
          method: "POST",
          headers: { authorization: `Bearer ${cascadeSecret}` },
          body: { text: "工程已删" },
        })
      ).status,
    ).toBe(401);

    expect(
      (await call(stageApp.app, ROTATE(randomUUID()), { method: "POST", cookie: adminCookie }))
        .status,
    ).toBe(404);
    expect(
      (await call(stageApp.app, TOKEN(randomUUID()), { method: "DELETE", cookie: adminCookie }))
        .status,
    ).toBe(404);
  });
});
