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
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { cannedGit, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";

/**
 * 托管应用任务投递管理面权限隔离、严格入参校验与旧路径退役集成测试（AT-02、AT-03、AT-09，2026-12-07）。
 */

const PASSWORD = "app-tasks-guards-pw-1";
const TOKENS = "/api/v1/app-tasks/tokens";
const TOKEN = (id: string): string => `${TOKENS}/${id}`;
const ROTATE = (id: string): string => `${TOKEN(id)}/rotate`;
const SUBMIT = "/api/v1/app-tasks";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stageApp: TestApp;
let adminCookie: string;
let adminId: string;
let memberCookie: string;
let memberId: string;

async function appTaskEventCount(db: Db): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from events where source = 'app-tasks'`,
  );
  return (rows.rows[0] as { n: number }).n;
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
    username: "atg-admin",
    password: PASSWORD,
    isAdmin: true,
  });
  const alice = await seedUser(database.db, {
    username: "atg-member",
    password: PASSWORD,
    isAdmin: false,
  });
  adminId = chief.id;
  memberId = alice.id;
  adminCookie = (await loginAs(stageApp.app, "atg-admin", PASSWORD)).cookie;
  memberCookie = (await loginAs(stageApp.app, "atg-member", PASSWORD)).cookie;
}, 30_000);

afterAll(async () => {
  await shutdownApp(stageApp, database);
  await roots.removeAll();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('app-tasks', 'queue')`);
  await database.db.execute(sql`delete from app_task_tokens`);
  await database.db.execute(sql`delete from project_groups`);
  await database.db.execute(sql`delete from projects`);
});

describe("管理面严格限管理员与零回环例外（AT-09）", () => {
  it("5 条管理路由：未登录 401、普通用户/同工程授权组成员/工程创建者 403、伪造回环与身份头仍 401", async () => {
    const project = await seedProject(database.db, {
      slug: "member-owned",
      createdById: memberId,
    });
    const grp = await call(stageApp.app, "/api/v1/groups", {
      method: "POST",
      cookie: adminCookie,
      body: { name: `grp-${randomUUID().slice(0, 6)}` },
    });
    const groupId = (grp.body as { group: { id: string } }).group.id;
    await call(stageApp.app, `/api/v1/groups/${groupId}/members`, {
      method: "PUT",
      cookie: adminCookie,
      body: { userIds: [memberId] },
    });
    await call(stageApp.app, `/api/v1/groups/${groupId}/projects`, {
      method: "PUT",
      cookie: adminCookie,
      body: { projectIds: [project.id] },
    });

    const sampleId = randomUUID();
    const cases: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: TOKENS },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "t1" } },
      { method: "PATCH", path: TOKEN(sampleId), body: { name: "t2" } },
      { method: "POST", path: ROTATE(sampleId) },
      { method: "DELETE", path: TOKEN(sampleId) },
    ];
    for (const c of cases) {
      const unauth = await call(stageApp.app, c.path, { method: c.method, body: c.body });
      expect(unauth.status, `unauth ${c.method} ${c.path}`).toBe(401);
      expect(unauth.error?.code).toBe("auth_required");

      const spoofed = await call(stageApp.app, c.path, {
        method: c.method,
        body: c.body,
        headers: {
          "x-forwarded-for": "127.0.0.1",
          "x-real-ip": "127.0.0.1",
          "x-nexus-user": "atg-admin",
          "x-nexus-role": "admin",
        },
      });
      expect(spoofed.status, `spoofed ${c.method} ${c.path}`).toBe(401);

      const forbidden = await call(stageApp.app, c.path, {
        method: c.method,
        cookie: memberCookie,
        body: c.body,
      });
      expect(forbidden.status, `member ${c.method} ${c.path}`).toBe(403);
      expect(forbidden.error?.code).toBe("auth_forbidden");
    }
    expect(await appTaskEventCount(database.db)).toBe(0);
  });
});

describe("管理面严格校验与旧路径 404（AT-02、AT-03）", () => {
  it("表驱动非法入参一律 400 invalid_request 且零写库零事件；旧信箱路径与未知子路径回 404", async () => {
    const project = await seedProject(database.db, { slug: "valid-proj", createdById: adminId });
    const issued = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: project.id, name: "seed" },
    });
    const tokenId = (issued.body as { token: { id: string } }).token.id;
    const eventsBefore = await appTaskEventCount(database.db);

    const badRequests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: `${TOKENS}?projectId=not-a-uuid` },
      { method: "GET", path: `${TOKENS}?unknown=1` },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "a\u0000b" } },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "a\nb" } },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "   " } },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "x", secret: "s" } },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "x", tokenHash: "h" } },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "x", apiKey: "k" } },
      { method: "POST", path: TOKENS, body: { projectId: project.id, name: "x", password: "p" } },
      {
        method: "POST",
        path: TOKENS,
        body: { projectId: project.id, name: "x", rateLimitPerMinute: 0 },
      },
      {
        method: "POST",
        path: TOKENS,
        body: { projectId: project.id, name: "x", dailyLimit: 10001 },
      },
      { method: "PATCH", path: TOKEN(tokenId), body: {} },
      { method: "PATCH", path: TOKEN(tokenId), body: { projectId: project.id, name: "y" } },
      { method: "PATCH", path: TOKEN("not-uuid"), body: { name: "y" } },
    ];
    for (const req of badRequests) {
      const res = await call(stageApp.app, req.path, {
        method: req.method,
        cookie: adminCookie,
        body: req.body,
      });
      expect(res.status, `${req.method} ${req.path}`).toBe(400);
      expect(res.error?.code).toBe("invalid_request");
    }
    expect(await appTaskEventCount(database.db)).toBe(eventsBefore);

    for (const [method, path] of [
      ["POST", "/api/ai/demo/message"],
      ["GET", SUBMIT],
      ["GET", "/api/v1/app-tasks/unknown"],
      ["POST", "/api/v1/app-tasks/extra"],
    ] as const) {
      const res = await call(stageApp.app, path, { method, cookie: adminCookie });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.error?.code).toBe("not_found");
    }
  });
});
