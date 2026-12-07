import type { DatabaseHandle } from "@nexus/db";
import { authErrorCodes } from "@nexus/identity";
import { DEDUPE_MAX_CODEPOINTS, TASK_TEXT_MAX_CODEPOINTS } from "@nexus/queue";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { disabledBatchDispatchQueuePort } from "./batch-dispatch-module.ts";
import { composeApp } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import {
  boot,
  call,
  clock,
  createTestDatabase,
  loginAs,
  memoryLog,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { cannedGit, leaksPath, projectRoots, seedProject } from "./testing/projects.ts";
import { eventCount, queueTimers, taskCount } from "./testing/queue-stage.ts";

/**
 * 多工程批量派单路由边界、鉴权防绕过、严格入参、零路径泄露与部署面隔离集成测试
 * （BD-02、BD-03、BD-04、BD-11，2026-12-07）。
 */

const PASSWORD = "batch-routes-pw-1";
const DISPATCH = "/api/v1/batch-dispatch";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let rootDir: string;
let stageApp: TestApp;
let aliceId: string;
let aliceCookie: string;

function uuidAt(n: number): string {
  return `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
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

  const alice = await seedUser(database.db, { username: "bd-alice", password: PASSWORD });
  aliceId = alice.id;
  aliceCookie = (await loginAs(stageApp.app, "bd-alice", PASSWORD)).cookie;
}, 30_000);

afterAll(async () => {
  await shutdownApp(stageApp, database);
  await roots.removeAll();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('batch-dispatch', 'queue')`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from project_groups`);
  await database.db.execute(sql`delete from projects`);
});

describe("旧路径不保留、未登录 401 零回环免鉴权与跨站 Origin 403（BD-03）", () => {
  it("POST /api/agents/broadcast、错误方法与未知子路径一律 404 not_found", async () => {
    const cases: Array<[string, string, unknown?]> = [
      ["POST", "/api/agents/broadcast", { text: "legacy" }],
      ["GET", "/api/agents/broadcast"],
      ["GET", DISPATCH],
      ["DELETE", DISPATCH],
      ["POST", `${DISPATCH}/extra`, { projectIds: [randomUUID()], text: "x" }],
    ];
    for (const [method, path, body] of cases) {
      const reply = await call(stageApp.app, path, { method, cookie: aliceCookie, body });
      expect(reply.status, `${method} ${path}`).toBe(404);
      expect(reply.error?.code, `${method} ${path}`).toBe("not_found");
    }
  });

  it("未登录与伪造回环/身份头一律 401 auth_required；跨站 Origin 回 403 csrf_origin_mismatch；队列与事件零变动", async () => {
    const project = await seedProject(database.db, { slug: "auth-proj", createdById: aliceId });
    const tasksBefore = await taskCount(database.db);
    const eventsBefore = await eventCount(database.db);

    const headerSets: Array<[string, Record<string, string>]> = [
      ["无头", {}],
      ["伪造回环 IP", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" }],
      ["伪造身份头", { "x-nexus-user": aliceId, "x-forwarded-for": "127.0.0.1" }],
      ["乱填 Bearer", { authorization: `Bearer ${randomUUID()}` }],
    ];
    for (const [label, headers] of headerSets) {
      const reply = await call(stageApp.app, DISPATCH, {
        method: "POST",
        headers,
        body: { projectIds: [project.id], text: "未登录试探" },
      });
      expect(reply.status, label).toBe(401);
      expect(reply.error?.code, label).toBe(authErrorCodes.required);
    }

    const crossOrigin = await call(stageApp.app, DISPATCH, {
      method: "POST",
      cookie: aliceCookie,
      origin: "https://evil.example",
      body: { projectIds: [project.id], text: "跨站写请求" },
    });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.error?.code).toBe("csrf_origin_mismatch");

    expect(await taskCount(database.db)).toBe(tasksBefore);
    expect(await eventCount(database.db)).toBe(eventsBefore);
  });
});

describe("严格入参、去重与上限把关（BD-02）", () => {
  it("非法体一律 400 invalid_request 且队列与事件零变动", async () => {
    const p1 = await seedProject(database.db, { slug: "bad-p1", createdById: aliceId });
    const tasksBefore = await taskCount(database.db);
    const eventsBefore = await eventCount(database.db);

    const invalidBodies: Array<[string, unknown]> = [
      ["缺 projectIds", { text: "ok" }],
      ["缺 text", { projectIds: [p1.id] }],
      ["空数组", { projectIds: [], text: "ok" }],
      [
        "超过 20 工程",
        { projectIds: Array.from({ length: 21 }, (_, i) => uuidAt(i + 1)), text: "ok" },
      ],
      ["非 UUID", { projectIds: ["demo-slug"], text: "ok" }],
      ["重复 UUID", { projectIds: [p1.id, p1.id], text: "ok" }],
      ["大小写重复 UUID", { projectIds: [p1.id.toLowerCase(), p1.id.toUpperCase()], text: "ok" }],
      ["空正文", { projectIds: [p1.id], text: "   \n\t " }],
      ["text 含 U+0000", { projectIds: [p1.id], text: "前\u0000后" }],
      [
        "text 超 20,000 码点",
        { projectIds: [p1.id], text: "字".repeat(TASK_TEXT_MAX_CODEPOINTS + 1) },
      ],
      ["非法 priority", { projectIds: [p1.id], text: "ok", priority: "urgent" }],
      ["dedupeKey 含 U+0000", { projectIds: [p1.id], text: "ok", dedupeKey: "k\u00001" }],
      [
        "dedupeKey 超 128 码点",
        { projectIds: [p1.id], text: "ok", dedupeKey: "k".repeat(DEDUPE_MAX_CODEPOINTS + 1) },
      ],
      ["未知键 source", { projectIds: [p1.id], text: "ok", source: "api" }],
      ["未知键 createdById", { projectIds: [p1.id], text: "ok", createdById: aliceId }],
      ["未知键 status", { projectIds: [p1.id], text: "ok", status: "queued" }],
      ["未知键 mode", { projectIds: [p1.id], text: "ok", mode: "tmux" }],
      ["未知键 broadcastAll", { projectIds: [p1.id], text: "ok", broadcastAll: true }],
      ["未知键 session", { projectIds: [p1.id], text: "ok", session: "s1" }],
    ];

    for (const [label, body] of invalidBodies) {
      const reply = await call(stageApp.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        body,
      });
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
      expect(leaksPath(JSON.stringify(reply.body), rootDir), label).toBe(false);
    }

    expect(await taskCount(database.db)).toBe(tasksBefore);
    expect(await eventCount(database.db)).toBe(eventsBefore);
  });

  it("收窄 tuning.maxProjects=2 时 3 个工程回 400 invalid_request 且零写入", async () => {
    const p1 = await seedProject(database.db, { slug: "cap-1", createdById: aliceId });
    const p2 = await seedProject(database.db, { slug: "cap-2", createdById: aliceId });
    const p3 = await seedProject(database.db, { slug: "cap-3", createdById: aliceId });
    const time = clock();
    const narrowed = await boot({
      db: database.db,
      clock: time,
      projectsRoot: rootDir,
      dataDir: rootDir,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(time) },
      batchDispatch: { tuning: { maxProjects: 2 } },
    });
    try {
      const tasksBefore = await taskCount(database.db);
      const eventsBefore = await eventCount(database.db);
      const reply = await call(narrowed.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        body: { projectIds: [p1.id, p2.id, p3.id], text: "验证收窄上限" },
      });
      expect(reply.status).toBe(400);
      expect(reply.error?.code).toBe("invalid_request");
      expect(await taskCount(database.db)).toBe(tasksBefore);
      expect(await eventCount(database.db)).toBe(eventsBefore);
    } finally {
      await shutdownApp(narrowed, { close: async () => undefined });
    }
  });
});

describe("部署面边界（BD-11）", () => {
  it("faceMode=prod 不挂载路由回 404 且占位口拒调；faceMode=dev 正常挂载可用", async () => {
    const p1 = await seedProject(database.db, { slug: "face-p1", createdById: aliceId });
    const time = clock();
    const prod = await composeApp({
      db: database.db,
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot: rootDir,
      dataDir: rootDir,
      projectDocsRoot: rootDir,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(time) },
      now: time.now,
      faceMode: "prod",
    });
    try {
      const prodReply = await call(prod.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        body: { projectIds: [p1.id], text: "prod 不应受理" },
      });
      expect(prodReply.status).toBe(404);
      expect(prodReply.error?.code).toBe("not_found");
    } finally {
      await shutdownApp(prod, { close: async () => undefined });
    }

    await expect(
      disabledBatchDispatchQueuePort.enqueueInternal({
        projectId: p1.id,
        text: "x",
        priority: "low",
        source: "batch-dispatch",
      }),
    ).rejects.toThrow();

    const dev = await composeApp({
      db: database.db,
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot: rootDir,
      dataDir: rootDir,
      projectDocsRoot: rootDir,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(time) },
      now: time.now,
      faceMode: "dev",
    });
    try {
      const devReply = await call(dev.app, DISPATCH, {
        method: "POST",
        cookie: aliceCookie,
        body: { projectIds: [p1.id], text: "dev 模式派单" },
      });
      expect(devReply.status).toBe(200);
      expect((devReply.body as { summary: { created: number } }).summary.created).toBe(1);
    } finally {
      await shutdownApp(dev, { close: async () => undefined });
    }
  });
});
