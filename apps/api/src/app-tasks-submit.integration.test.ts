import type { DatabaseHandle } from "@nexus/db";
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
import { queueTimers, taskCount } from "./testing/queue-stage.ts";

/**
 * 托管应用投递守卫（零正文读取先验 401）、无损限体 413 与异源 Origin 403 集成测试（AT-10、AT-11，2026-12-07）。
 */

const PASSWORD = "submit-guard-pw-1";
const TOKENS = "/api/v1/app-tasks/tokens";
const SUBMIT = "/api/v1/app-tasks";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stageApp: TestApp;
let adminCookie: string;
let adminId: string;

function postRaw(
  app: TestApp["app"],
  options: {
    authorization?: string;
    headers?: Record<string, string>;
    rawBody?: string | ReadableStream<Uint8Array>;
  } = {},
): Promise<Response> | Response {
  const headers: Record<string, string> = { host: "127.0.0.1:4261", ...options.headers };
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  const init: RequestInit & { duplex?: "half" } = { method: "POST", headers };
  if (options.rawBody !== undefined) {
    init.body = options.rawBody;
    if (typeof options.rawBody !== "string") init.duplex = "half";
  }
  return app.request(SUBMIT, init);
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
    username: "sub-guard-admin",
    password: PASSWORD,
    isAdmin: true,
  });
  adminId = chief.id;
  adminCookie = (await loginAs(stageApp.app, "sub-guard-admin", PASSWORD)).cookie;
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

describe("先验 Bearer 令牌（零正文读取）与无损限体、来源保护（AT-10、AT-11）", () => {
  it("仅带管理员 Cookie、伪造回环头、缺/畸形/Unicode 令牌发非 JSON 正文均先回 401 而非 400/500", async () => {
    const cases: Array<{
      label: string;
      authorization?: string;
      headers?: Record<string, string>;
    }> = [
      { label: "cookie-only", headers: { cookie: adminCookie } },
      {
        label: "loopback-spoof",
        headers: { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" },
      },
      { label: "basic-auth", authorization: "Basic dXNlcjpwYXNz" },
      { label: "unknown-token", authorization: "Bearer nx_task_nonexistent_token_12345" },
      { label: "unicode-latin1", authorization: "Bearer bad-\u00b2-token" },
      { label: "oversized-token", authorization: `Bearer ${"a".repeat(129)}` },
    ];
    for (const c of cases) {
      const res = await postRaw(stageApp.app, {
        ...(c.authorization === undefined ? {} : { authorization: c.authorization }),
        headers: { "content-type": "application/json", ...c.headers },
        rawBody: "{not-valid-json",
      });
      expect(res.status, c.label).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code, c.label).toBe(
        "app_tasks_token_invalid",
      );
    }
    expect(await taskCount(database.db)).toBe(0);
  });

  it("Content-Length 与分块流超限回 413；合法分块流与接近 20000 码点正文 201；异源 Origin 回 403", async () => {
    const project = await seedProject(database.db, { slug: "limit-body", createdById: adminId });
    const issued = await call(stageApp.app, TOKENS, {
      method: "POST",
      cookie: adminCookie,
      body: { projectId: project.id, name: "body-bot" },
    });
    const secret = (issued.body as { secret: string }).secret;

    const bigValid = await call(stageApp.app, SUBMIT, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "正".repeat(19_500) },
    });
    expect(bigValid.status).toBe(201);

    const crossOrigin = await call(stageApp.app, SUBMIT, {
      method: "POST",
      origin: "https://evil.example",
      headers: { authorization: `Bearer ${secret}` },
      body: { text: "来自异源浏览器" },
    });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.error?.code).toBe("csrf_origin_mismatch");

    const root2 = await roots.fresh();
    const tightTime = clock();
    const tightApp = await boot({
      db: database.db,
      clock: tightTime,
      projectsRoot: root2,
      dataDir: root2,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(tightTime) },
      appTasks: { tuning: { maxBodyBytes: 4096 } },
    });
    try {
      const beforeTasks = await taskCount(database.db);
      const smallBody = JSON.stringify({ text: "chunked-valid-task" });
      const okStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from(smallBody.slice(0, 10), "utf8"));
          controller.enqueue(Buffer.from(smallBody.slice(10), "utf8"));
          controller.close();
        },
      });
      const okChunked = await postRaw(tightApp.app, {
        authorization: `Bearer ${secret}`,
        headers: { "content-type": "application/json" },
        rawBody: okStream,
      });
      expect(okChunked.status).toBe(201);

      const overBody = JSON.stringify({ text: "x".repeat(5000) });
      const overCl = await postRaw(tightApp.app, {
        authorization: `Bearer ${secret}`,
        headers: {
          "content-type": "application/json",
          "content-length": String(overBody.length),
        },
        rawBody: overBody,
      });
      expect(overCl.status).toBe(413);
      const clErr = (await overCl.json()) as {
        error: { code: string; details?: { maxBytes?: number } };
      };
      expect(clErr.error.code).toBe("app_tasks_payload_too_large");
      expect(clErr.error.details?.maxBytes).toBe(4096);

      const overStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from(overBody, "utf8"));
          controller.close();
        },
      });
      const overChunked = await postRaw(tightApp.app, {
        authorization: `Bearer ${secret}`,
        headers: { "content-type": "application/json" },
        rawBody: overStream,
      });
      expect(overChunked.status).toBe(413);
      expect(((await overChunked.json()) as { error: { code: string } }).error.code).toBe(
        "app_tasks_payload_too_large",
      );
      expect(await taskCount(database.db)).toBe(beforeTasks + 1);
    } finally {
      await shutdownApp(tightApp, { close: async () => undefined });
    }
  });
});
