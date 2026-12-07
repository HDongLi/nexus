import { createAppTasksRepo, type AppTasksRepo } from "@nexus/app-tasks";
import type { DatabaseHandle } from "@nexus/db";
import type { FaceMode } from "@nexus/identity";
import type { Inspection } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import {
  boot,
  call,
  clock,
  createTestDatabase,
  loginAs,
  memoryLog,
  seedUser,
} from "./testing/kit.ts";
import { cannedGit, leaksPath, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";

/**
 * 托管应用任务投递部署面隔离、零外泄与零信箱文件、仓储抛错事务回滚集成测试（AT-03、AT-04、AT-15、AT-17，2026-12-07）。
 */

const PASSWORD = "iso-password-1";
const TOKENS = "/api/v1/app-tasks/tokens";
const SUBMIT = "/api/v1/app-tasks";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

const inspectStub: Inspection = (text) =>
  text.includes("BLOCK_ME")
    ? { text, hits: [{ type: "blocked_test", count: 1 }], verdict: "blocked" }
    : { text, hits: [], verdict: "passed" };

async function mountFace(faceMode: FaceMode, root: string): Promise<Composed> {
  const time = clock(new Date("2026-12-07T10:00:15.000Z"));
  return composeApp({
    db: database.db,
    log: memoryLog().log,
    version: "9.9.9",
    runtime: "vtest",
    passwordMinLength: 8,
    projectsRoot: join(root, "projects"),
    dataDir: join(root, "data"),
    projectDocsRoot: join(root, "project-docs"),
    projects: { git: cannedGit() },
    queue: { timers: queueTimers(time) },
    now: time.now,
    faceMode,
  });
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('app-tasks', 'queue')`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from app_task_tokens`);
  await database.db.execute(sql`delete from projects`);
  await database.db.execute(sql`delete from identity_sessions`);
  await database.db.execute(sql`delete from identity_users`);
});

describe("NEXUS_FACE_MODE 部署面边界（AT-15）", () => {
  it("faceMode=all/dev 全通；faceMode=prod 全部 6 条路由（含有效/无效 Bearer）均回 404 not_found", async () => {
    const root = await roots.fresh();
    const allFace = await mountFace("all", root);
    const devFace = await mountFace("dev", root);
    const prodFace = await mountFace("prod", root);
    try {
      const chief = await seedUser(database.db, {
        username: "fm-admin",
        password: PASSWORD,
        isAdmin: true,
      });
      const project = await seedProject(database.db, { slug: "fm-proj", createdById: chief.id });
      const cookie = (await loginAs(allFace.app, "fm-admin", PASSWORD)).cookie;

      const issued = await call(allFace.app, TOKENS, {
        method: "POST",
        cookie,
        body: { projectId: project.id, name: "fm-tok" },
      });
      expect(issued.status).toBe(201);
      const { token, secret } = issued.body as { token: { id: string }; secret: string };
      expect(
        (
          await call(allFace.app, SUBMIT, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}` },
            body: { text: "from-all" },
          })
        ).status,
      ).toBe(201);

      expect((await call(devFace.app, TOKENS, { cookie })).status).toBe(200);
      expect(
        (
          await call(devFace.app, SUBMIT, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}` },
            body: { text: "from-dev" },
          })
        ).status,
      ).toBe(201);

      const prodCases: Array<{
        method: string;
        path: string;
        cookie?: string;
        headers?: Record<string, string>;
        body?: unknown;
      }> = [
        { method: "GET", path: TOKENS, cookie },
        { method: "POST", path: TOKENS, cookie, body: { projectId: project.id, name: "x" } },
        { method: "PATCH", path: `${TOKENS}/${token.id}`, cookie, body: { name: "y" } },
        { method: "POST", path: `${TOKENS}/${token.id}/rotate`, cookie },
        { method: "DELETE", path: `${TOKENS}/${token.id}`, cookie },
        {
          method: "POST",
          path: SUBMIT,
          headers: { authorization: `Bearer ${secret}` },
          body: { text: "valid-in-prod" },
        },
        {
          method: "POST",
          path: SUBMIT,
          headers: { authorization: "Bearer bad" },
          body: { text: "bad-in-prod" },
        },
      ];
      for (const c of prodCases) {
        const res = await call(prodFace.app, c.path, {
          method: c.method,
          ...(c.cookie === undefined ? {} : { cookie: c.cookie }),
          ...(c.headers === undefined ? {} : { headers: c.headers }),
          ...(c.body === undefined ? {} : { body: c.body }),
        });
        expect(res.status, `prod ${c.method} ${c.path}`).toBe(404);
        expect(res.error?.code, `prod ${c.method} ${c.path}`).toBe("not_found");
      }
    } finally {
      await shutdownApp(allFace, { close: async () => undefined });
      await shutdownApp(devFace, { close: async () => undefined });
      await shutdownApp(prodFace, { close: async () => undefined });
    }
  });
});

describe("零凭据与零服务器路径外泄（AT-03、AT-04）与事务回滚（AT-17）", () => {
  it("哨兵路径与真实明文跑通全流程零外泄、DATA_DIR 零信箱文件；仓储抛错回滚零孤儿事件", async () => {
    const sentinelBase = await roots.fresh();
    const sentinelDataDir = join(sentinelBase, "SENTINEL-DATA-DIR-9021");
    const sentinelProjectsRoot = join(sentinelBase, "SENTINEL-PROJECTS-ROOT-9021");
    const time = clock();
    const app = await boot({
      db: database.db,
      clock: time,
      dataDir: sentinelDataDir,
      projectsRoot: sentinelProjectsRoot,
      projects: { git: cannedGit() },
      sessions: { inspect: inspectStub },
      queue: { timers: queueTimers(time) },
    });
    try {
      const chief = await seedUser(database.db, {
        username: "sec-admin",
        password: PASSWORD,
        isAdmin: true,
      });
      const admin = await loginAs(app.app, "sec-admin", PASSWORD);
      const project = await seedProject(database.db, { slug: "sec-proj", createdById: chief.id });

      const issued = await call(app.app, TOKENS, {
        method: "POST",
        cookie: admin.cookie,
        body: { projectId: project.id, name: "sentinel-tok" },
      });
      const { token, secret } = issued.body as { token: { id: string }; secret: string };

      const captured: unknown[] = [];
      captured.push((await call(app.app, TOKENS, { cookie: admin.cookie })).body);
      captured.push(
        (
          await call(app.app, `${TOKENS}/${token.id}`, {
            method: "PATCH",
            cookie: admin.cookie,
            body: { dailyLimit: 50 },
          })
        ).body,
      );
      const subOk = await call(app.app, SUBMIT, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: { text: "SENTINEL-TASK-BODY-7712", dedupeKey: "dk-1" },
      });
      expect(subOk.status).toBe(201);
      captured.push(subOk.body);
      captured.push(
        (
          await call(app.app, SUBMIT, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}` },
            body: { text: "BLOCK_ME" },
          })
        ).body,
      );
      captured.push(
        (
          await call(app.app, SUBMIT, {
            method: "POST",
            headers: { authorization: "Bearer wrong" },
            body: { text: "nope" },
          })
        ).body,
      );

      const eventsDump = JSON.stringify(
        (await database.db.execute(sql`select * from events where source = 'app-tasks'`)).rows,
      );
      const tokenTableDump = JSON.stringify(
        (await database.db.execute(sql`select * from app_task_tokens`)).rows,
      );
      const queueRowsDump = JSON.stringify(
        (await database.db.execute(sql`select id, source, created_by_id from queue_tasks`)).rows,
      );
      const responsesDump = JSON.stringify(captured);
      const logsDump = JSON.stringify(app.log.entries());

      for (const blob of [responsesDump, eventsDump, tokenTableDump, queueRowsDump, logsDump]) {
        expect(blob).not.toContain(secret);
        expect(leaksPath(blob, sentinelDataDir)).toBe(false);
        expect(leaksPath(blob, sentinelProjectsRoot)).toBe(false);
      }
      const hashRow = (
        await database.db.execute(
          sql`select token_hash from app_task_tokens where id = ${token.id}`,
        )
      ).rows[0] as { token_hash: string };
      for (const blob of [responsesDump, eventsDump, logsDump]) {
        expect(blob).not.toContain(hashRow.token_hash);
        expect(blob).not.toContain("SENTINEL-TASK-BODY-7712");
      }

      const dataEntries = await readdir(sentinelDataDir).catch(() => []);
      expect(dataEntries).not.toContain("app-messages");
      expect(dataEntries.some((name) => name.endsWith(".jsonl") || name.endsWith(".token"))).toBe(
        false,
      );
    } finally {
      await shutdownApp(app, { close: async () => undefined });
    }

    const realRepo = createAppTasksRepo();
    const throwingRepo: AppTasksRepo = {
      ...realRepo,
      async insert(tx, row) {
        await realRepo.insert(tx, row);
        throw new Error("simulated-db-failure-after-insert");
      },
    };
    const rootRb = await roots.fresh();
    const rbTime = clock();
    const rbApp = await boot({
      db: database.db,
      clock: rbTime,
      projectsRoot: rootRb,
      dataDir: rootRb,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(rbTime) },
      appTasks: { repo: throwingRepo },
    });
    try {
      const admin = await loginAs(rbApp.app, "sec-admin", PASSWORD);
      const p = (await database.db.execute(sql`select id from projects where slug = 'sec-proj'`))
        .rows[0] as { id: string };
      const countOf = async (query: ReturnType<typeof sql>) =>
        ((await database.db.execute(query)).rows[0] as { n: number }).n;
      const rowsBefore = await countOf(sql`select count(*)::int as n from app_task_tokens`);
      const evBefore = await countOf(
        sql`select count(*)::int as n from events where source = 'app-tasks'`,
      );

      const failed = await call(rbApp.app, TOKENS, {
        method: "POST",
        cookie: admin.cookie,
        body: { projectId: p.id, name: "should-rollback" },
      });
      expect(failed.status).toBe(500);
      expect(await countOf(sql`select count(*)::int as n from app_task_tokens`)).toBe(rowsBefore);
      expect(
        await countOf(sql`select count(*)::int as n from events where source = 'app-tasks'`),
      ).toBe(evBefore);
    } finally {
      await shutdownApp(rbApp, { close: async () => undefined });
    }
  });
});
