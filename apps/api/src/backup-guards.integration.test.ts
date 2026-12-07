import { createFakeBackupServer, type BackupRunShape, type BackupStatusShape } from "@nexus/backup";
import { createFakeDataServer } from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import { createFakeServerExecutor } from "@nexus/deploy";
import { createFakeExecutor } from "@nexus/servers";
import { sql } from "drizzle-orm";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import { dataDeclaration, TWO_PATHS } from "./testing/data-map-stage.ts";
import { APP_ROOT, declaration, DEPLOY, SERVERS } from "./testing/deploy-endpoints.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { call, clock, createTestDatabase, memoryLog, type MemoryLog } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";
import { TEST_IDENTITY } from "./testing/sandboxes.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 备份模块鉴权、入参、旧路径、防外泄、并发互斥、声明读取与事件事务回滚集成测试
 * （规格 BK-01..BK-06、BK-16）。
 */

const BACKUPS = {
  status: "/api/v1/backups/status",
  artifacts: "/api/v1/backups/artifacts",
  runs: "/api/v1/backups/runs",
  runDetail: (id: string) => `/api/v1/backups/runs/${id}`,
  start: "/api/v1/backups/run",
} as const;

let database: DatabaseHandle;
let rootDir = "";
let composed: Composed;
let log: MemoryLog;
let backupFake: ReturnType<typeof createFakeBackupServer>;
let aliceCookie = "";
let chiefCookie = "";
let deployedBindingId = "";
let deployedHost = "";

const db = (): Db => database.db;

async function pushFiles(
  projectsRoot: string,
  projectId: string,
  files: Record<string, string>,
): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-bk-git-"));
  try {
    await git(["clone", "-q", join(projectsRoot, `${projectId}.git`), "."], tmp);
    for (const [name, content] of Object.entries(files)) {
      const target = join(tmp, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    await git([...TEST_IDENTITY, "add", "-A"], tmp);
    await git([...TEST_IDENTITY, "commit", "-q", "-m", "test commit"], tmp);
    await git(["push", "-q", "origin", "HEAD:main"], tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function deploySpot(
  projectsRoot: string,
  prefix: string,
  dataJson: string | null,
): Promise<{ projectId: string; serverId: string; bindingId: string; host: string }> {
  const projectId = createdId(
    await createProject(composed.app, chiefCookie, { slug: fresh(`${prefix}-proj`) }),
  );
  await pushFiles(projectsRoot, projectId, {
    "nexus.deploy.json": declaration(),
    ...(dataJson === null ? {} : { "nexus.data.json": dataJson }),
    "README.md": "# test\n",
  });
  const srvRes = await call(composed.app, SERVERS.list, {
    method: "POST",
    cookie: chiefCookie,
    body: { name: fresh(`${prefix}-srv`) },
  });
  const serverId = (srvRes.body as { server: { id: string } }).server.id;
  const conn = ownHost(prefix);
  await call(composed.app, SERVERS.settings(serverId), {
    method: "PUT",
    cookie: chiefCookie,
    body: { connection: conn, appRoot: APP_ROOT },
  });
  const bindingId = bindingIdOf(
    await call(composed.app, DEPLOY.bindings, {
      method: "POST",
      cookie: chiefCookie,
      body: { projectId, serverId },
    }),
  );
  await call(composed.app, DEPLOY.release(bindingId), { method: "POST", cookie: chiefCookie });
  await composed.deploy.runner.whenIdle();
  await composed.dataMap.service.whenIdle();
  return { projectId, serverId, bindingId, host: conn.host };
}

beforeAll(async () => {
  database = await createTestDatabase();
  rootDir = await mkdtemp(join(tmpdir(), "nexus-bk-guards-"));
  const projectsRoot = join(rootDir, "projects");
  const dataDir = join(rootDir, "data");
  await mkdir(projectsRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const time = clock(new Date("2026-12-06T02:00:00.000Z"));
  const timers = queueTimers(time);
  log = memoryLog();
  const base = createFakeExecutor({ now: time.now, timers });
  const deployFake = createFakeServerExecutor({ base: base.executor, now: time.now, timers });
  const dataFake = createFakeDataServer({ base: base.executor, now: time.now, timers });
  backupFake = createFakeBackupServer({ base: base.executor, now: time.now, timers });

  composed = await composeApp({
    db: db(),
    log: log.log,
    version: "9.9.9",
    runtime: "vtest",
    passwordMinLength: 8,
    projectsRoot,
    projectDocsRoot: join(rootDir, "docs"),
    dataDir,
    backupRoot: join(rootDir, "backups"),
    now: time.now,
    deploy: { executor: deployFake.executor, timers },
    dataMap: { executor: dataFake.executor, timers },
    backup: {
      executor: backupFake.executor,
      timers,
      tuning: { autoEnabled: false, keepCount: 2, registryKeepCount: 2 },
    },
  });

  aliceCookie = (await signIn(db(), composed.app, "bk-user", false)).cookie;
  chiefCookie = (await signIn(db(), composed.app, "bk-admin", true)).cookie;

  const spot = await deploySpot(projectsRoot, "bk-g1", TWO_PATHS);
  deployedBindingId = spot.bindingId;
  deployedHost = spot.host;
}, 90_000);

afterAll(async () => {
  await shutdownApp(composed, database);
  if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("管理级鉴权与旧路径拒绝（规格 BK-01、BK-03、B-013）", () => {
  const routes: Array<[string, string]> = [
    ["GET", BACKUPS.status],
    ["GET", BACKUPS.artifacts],
    ["GET", BACKUPS.runs],
    ["GET", BACKUPS.runDetail("11111111-1111-4111-8111-111111111111")],
    ["POST", BACKUPS.start],
  ];

  it("未登录回 401（带回环头仍 401）；普通用户回 403；跨来源写请求回 403", async () => {
    for (const [method, path] of routes) {
      const anon = await call(composed.app, path, { method });
      expect(anon.status, `${method} ${path}`).toBe(401);

      const loopback = await call(composed.app, path, {
        method,
        headers: { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" },
      });
      expect(loopback.status, `loopback ${method} ${path}`).toBe(401);

      const nonAdmin = await call(composed.app, path, { method, cookie: aliceCookie });
      expect(nonAdmin.status, `user ${method} ${path}`).toBe(403);
      expect(nonAdmin.error?.code).toBe("auth_forbidden");
    }

    const csrf = await call(composed.app, BACKUPS.start, {
      method: "POST",
      cookie: chiefCookie,
      origin: "https://evil.example.test",
      body: {},
    });
    expect(csrf.status).toBe(403);
    expect(csrf.error?.code).toBe("csrf_origin_mismatch");
  });

  it("旧路径全部回 404 not_found（规格 BK-03）", async () => {
    const legacy: Array<[string, string]> = [
      ["GET", "/api/backup/list"],
      ["POST", "/api/backup/run"],
      ["GET", "/api/backup/dr-status"],
      ["POST", "/api/backup/dr-run"],
      ["GET", "/api/backup/dr-job"],
      ["GET", "/api/data/pull"],
      ["GET", "/api/data/snap_manifest"],
      ["GET", "/api/data/snap_chunk"],
      ["GET", "/api/data/dir_manifest"],
    ];
    for (const [method, path] of legacy) {
      const res = await call(composed.app, path, { method, cookie: chiefCookie });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.error?.code).toBe("not_found");
    }
  });
});

describe("严格入参校验与 404 预检（规格 BK-02、BK-06）", () => {
  it("非法入参回 400 invalid_request 且不写库、不发事件", async () => {
    const countRows = async (): Promise<[number, number]> => {
      const r = await db().execute(
        sql`select (select count(*)::int from backup_runs) as runs, (select count(*)::int from events where source = 'backup') as evs`,
      );
      const row = (r.rows as Array<{ runs: number; evs: number }>)[0];
      return [row?.runs ?? 0, row?.evs ?? 0];
    };
    const before = await countRows();
    const u1 = "11111111-1111-4111-8111-111111111111";
    const u2 = "22222222-2222-4222-8222-222222222222";

    const badPosts = [
      { projectId: u1, bindingId: u2 },
      { scope: "registry", projectId: u1 },
      { scope: "registry", bindingId: u2 },
      { scope: "invalid" },
      { extraField: true },
    ];
    for (const body of badPosts) {
      const res = await call(composed.app, BACKUPS.start, {
        method: "POST",
        cookie: chiefCookie,
        body,
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.error?.code).toBe("invalid_request");
    }

    for (const badPath of [
      `${BACKUPS.artifacts}?limit=0`,
      `${BACKUPS.artifacts}?limit=201`,
      `${BACKUPS.artifacts}?includePruned=yes`,
      `${BACKUPS.artifacts}?unknown=1`,
      `${BACKUPS.runs}?limit=0`,
      `${BACKUPS.runs}?limit=101`,
      BACKUPS.runDetail("not-a-uuid"),
    ]) {
      const res = await call(composed.app, badPath, { cookie: chiefCookie });
      expect(res.status, badPath).toBe(400);
      expect(res.error?.code).toBe("invalid_request");
    }

    expect(await countRows()).toEqual(before);

    // 不存在的 projectId / bindingId 触发前即回 404
    expect(
      (
        await call(composed.app, BACKUPS.start, {
          method: "POST",
          cookie: chiefCookie,
          body: { projectId: u1 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(composed.app, BACKUPS.start, {
          method: "POST",
          cookie: chiefCookie,
          body: { bindingId: u2 },
        })
      ).status,
    ).toBe(404);
    expect(await countRows()).toEqual(before);
  });
});

describe("异步单飞互斥、防外泄与声明异常（规格 BK-04、BK-05、BK-06）", () => {
  it("202 立即返回、并发触发回 409 backup_already_running（带 runningRunId），无请求体也接受", async () => {
    backupFake.script.push({ host: deployedHost, script: "backup", outcome: "hang", times: 1 });
    const first = await call(composed.app, BACKUPS.start, {
      method: "POST",
      cookie: chiefCookie,
      requestId: "req-single-flight",
    });
    expect(first.status).toBe(202);
    const run = (first.body as { run: BackupRunShape }).run;
    expect(run.status).toBe("running");
    expect(run.scope).toBe("all");

    await waitFor("远端备份挂起", () => backupFake.calls.length >= 1);

    const conflict = await call(composed.app, BACKUPS.start, {
      method: "POST",
      cookie: chiefCookie,
      body: { scope: "projects" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.error?.code).toBe("backup_already_running");
    expect(conflict.error?.details).toEqual({ runningRunId: run.id });

    const statusDuring = (await call(composed.app, BACKUPS.status, { cookie: chiefCookie }))
      .body as BackupStatusShape;
    expect(statusDuring.runningRunId).toBe(run.id);

    backupFake.releaseHanging();
    await composed.backup.service.whenIdle();

    const detail = await call(composed.app, BACKUPS.runDetail(run.id), { cookie: chiefCookie });
    expect(detail.status).toBe(200);
    expect((detail.body as { run: BackupRunShape }).run.status).toBe("succeeded");
  }, 60_000);

  it("远端 stderr 夹带路径与内部主机名：五条响应与事件均不含之，日志含之且带 runId（规格 BK-04）", async () => {
    const secretPath = "/srv/secret-prod-root/private-app/data/app.db";
    const secretHost = "secret-internal-node.example.test";
    backupFake.script.push({
      host: deployedHost,
      script: "backup",
      outcome: "fail",
      stderr: `fatal on ${secretHost}: cannot open ${secretPath}`,
      times: 2,
    });
    const res = await call(composed.app, BACKUPS.start, {
      method: "POST",
      cookie: chiefCookie,
      body: { scope: "projects", bindingId: deployedBindingId },
    });
    expect(res.status).toBe(202);
    const runId = (res.body as { run: BackupRunShape }).run.id;
    await composed.backup.service.whenIdle();

    const payloads = [
      (await call(composed.app, BACKUPS.status, { cookie: chiefCookie })).body,
      (await call(composed.app, BACKUPS.artifacts, { cookie: chiefCookie })).body,
      (await call(composed.app, BACKUPS.runs, { cookie: chiefCookie })).body,
      (await call(composed.app, BACKUPS.runDetail(runId), { cookie: chiefCookie })).body,
      (await db().execute(sql`select payload from events where source = 'backup'`)).rows,
    ];
    for (const payload of payloads) {
      const text = JSON.stringify(payload);
      expect(text).not.toContain(secretPath);
      expect(text).not.toContain(secretHost);
    }

    const matchedLogs = log
      .entries()
      .filter(
        (e) => e.runId === runId && typeof e.stderr === "string" && e.stderr.includes(secretPath),
      );
    expect(matchedLogs.length).toBeGreaterThan(0);
  }, 60_000);

  it("无声明/空声明记 skipped，损坏声明记 failed 且更新 lastFailedAt（规格 BK-06）", async () => {
    const projectsRoot = join(rootDir, "projects");
    const noDecl = await deploySpot(projectsRoot, "bk-nodecl", null);
    const emptyDecl = await deploySpot(projectsRoot, "bk-empty", dataDeclaration([]));
    const badDecl = await deploySpot(projectsRoot, "bk-bad", "{not-json");

    for (const [bindingId, expectedStatus] of [
      [noDecl.bindingId, "skipped"],
      [emptyDecl.bindingId, "skipped"],
      [badDecl.bindingId, "failed"],
    ] as const) {
      const start = await call(composed.app, BACKUPS.start, {
        method: "POST",
        cookie: chiefCookie,
        body: { scope: "projects", bindingId },
      });
      expect(start.status).toBe(202);
      const runId = (start.body as { run: BackupRunShape }).run.id;
      await composed.backup.service.whenIdle();
      const detail = (await call(composed.app, BACKUPS.runDetail(runId), { cookie: chiefCookie }))
        .body as { items: Array<{ status: string; reason: string }> };
      expect(detail.items[0]?.status).toBe(expectedStatus);
      expect(detail.items[0]?.reason.length).toBeGreaterThan(0);
    }

    const summary = await composed.backup.service.backupSummaryOf({
      projectId: badDecl.projectId,
      serverId: badDecl.serverId,
      bindingId: badDecl.bindingId,
    });
    expect(summary.lastFailedAt).not.toBe("");
  }, 90_000);
});
