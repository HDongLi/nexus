import {
  backupDirOf,
  createBackupRepo,
  createFakeBackupServer,
  type BackupArtifactListShape,
  type BackupRunShape,
  type BackupStatusShape,
} from "@nexus/backup";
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
import { TWO_PATHS } from "./testing/data-map-stage.ts";
import { APP_ROOT, declaration, DEPLOY, PROJECTS, SERVERS } from "./testing/deploy-endpoints.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { call, clock, createTestDatabase, memoryLog, type Clock } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";
import { TEST_IDENTITY } from "./testing/sandboxes.ts";

/**
 * 备份轮换保底、三类终态持久化、删除工程不阻塞、审计事件与 Track P6 扩展出口集成测试
 * （规格 BK-08、BK-12、BK-15、BK-16、BK-17）。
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
let time: Clock;
let backupFake: ReturnType<typeof createFakeBackupServer>;
let chiefCookie = "";

const db = (): Db => database.db;

async function pushFiles(
  projectsRoot: string,
  projectId: string,
  files: Record<string, string>,
): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-bk-runs-git-"));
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
  app: Composed,
  projectsRoot: string,
  prefix: string,
): Promise<{ projectId: string; serverId: string; bindingId: string; host: string }> {
  const projectId = createdId(
    await createProject(app.app, chiefCookie, { slug: fresh(`${prefix}-proj`) }),
  );
  await pushFiles(projectsRoot, projectId, {
    "nexus.deploy.json": declaration(),
    "nexus.data.json": TWO_PATHS,
    "README.md": "# test\n",
  });
  const srvRes = await call(app.app, SERVERS.list, {
    method: "POST",
    cookie: chiefCookie,
    body: { name: fresh(`${prefix}-srv`) },
  });
  const serverId = (srvRes.body as { server: { id: string } }).server.id;
  const conn = ownHost(prefix);
  await call(app.app, SERVERS.settings(serverId), {
    method: "PUT",
    cookie: chiefCookie,
    body: { connection: conn, appRoot: APP_ROOT },
  });
  const bindingId = bindingIdOf(
    await call(app.app, DEPLOY.bindings, {
      method: "POST",
      cookie: chiefCookie,
      body: { projectId, serverId },
    }),
  );
  await call(app.app, DEPLOY.release(bindingId), { method: "POST", cookie: chiefCookie });
  await app.deploy.runner.whenIdle();
  await app.dataMap.service.whenIdle();
  return { projectId, serverId, bindingId, host: conn.host };
}

async function triggerAndWait(
  app: Composed,
  body: Record<string, unknown>,
  requestId?: string,
): Promise<BackupRunShape> {
  const res = await call(app.app, BACKUPS.start, {
    method: "POST",
    cookie: chiefCookie,
    body,
    ...(requestId === undefined ? {} : { requestId }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  const started = (res.body as { run: BackupRunShape }).run;
  await app.backup.service.whenIdle();
  const detail = await call(app.app, BACKUPS.runDetail(started.id), { cookie: chiefCookie });
  return (detail.body as { run: BackupRunShape }).run;
}

beforeAll(async () => {
  database = await createTestDatabase();
  rootDir = await mkdtemp(join(tmpdir(), "nexus-bk-runs-"));
  const projectsRoot = join(rootDir, "projects");
  const dataDir = join(rootDir, "data");
  await mkdir(projectsRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  time = clock(new Date("2026-12-06T03:00:00.000Z"));
  const timers = queueTimers(time);
  const base = createFakeExecutor({ now: time.now, timers });
  const deployFake = createFakeServerExecutor({ base: base.executor, now: time.now, timers });
  const dataFake = createFakeDataServer({ base: base.executor, now: time.now, timers });
  backupFake = createFakeBackupServer({ base: base.executor, now: time.now, timers });

  composed = await composeApp({
    db: db(),
    log: memoryLog().log,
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

  chiefCookie = (await signIn(db(), composed.app, "bk-runs-admin", true)).cookie;
}, 90_000);

afterAll(async () => {
  await shutdownApp(composed, database);
  if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("成功后轮换修剪与失败保底（规格 BK-08）", () => {
  it("keepCount=2 连续成功 3 次仅留最新 2 份、第 1 份变 pruned；第 4 次失败旧份毫发无损且更新 lastFailedAt", async () => {
    const spot = await deploySpot(composed, join(rootDir, "projects"), "bk-prune");
    const remoteDir = backupDirOf(APP_ROOT, spot.projectId);

    for (let i = 1; i <= 3; i += 1) {
      time.tick(60_000);
      const run = await triggerAndWait(composed, { scope: "projects", bindingId: spot.bindingId });
      expect(run.status).toBe("succeeded");
      expect(run.succeededCount).toBe(2);
    }

    const retainedResp = (
      await call(composed.app, `${BACKUPS.artifacts}?bindingId=${spot.bindingId}`, {
        cookie: chiefCookie,
      })
    ).body as BackupArtifactListShape;
    // 2 条路径 × keepCount 2 = 4 份 retained
    expect(retainedResp.artifacts).toHaveLength(4);
    expect(retainedResp.artifacts.every((a) => a.status === "retained")).toBe(true);
    expect(backupFake.filesOn(spot.host, remoteDir)).toHaveLength(4);

    const allResp = (
      await call(
        composed.app,
        `${BACKUPS.artifacts}?bindingId=${spot.bindingId}&includePruned=true`,
        { cookie: chiefCookie },
      )
    ).body as BackupArtifactListShape;
    const pruned = allResp.artifacts.filter((a) => a.status === "pruned");
    expect(pruned).toHaveLength(2);
    expect(pruned.every((a) => a.prunedAt !== "")).toBe(true);

    // 第 4 次注入失败：既有 4 份 retained 毫发无损，lastFailedAt 更新
    time.tick(60_000);
    backupFake.script.push({ host: spot.host, script: "backup", outcome: "fail", times: 2 });
    const failRun = await triggerAndWait(composed, {
      scope: "projects",
      bindingId: spot.bindingId,
    });
    expect(failRun.status).toBe("failed");
    expect(failRun.failedCount).toBe(2);

    const afterFail = (
      await call(composed.app, `${BACKUPS.artifacts}?bindingId=${spot.bindingId}`, {
        cookie: chiefCookie,
      })
    ).body as BackupArtifactListShape;
    expect(afterFail.artifacts.map((a) => a.id)).toEqual(retainedResp.artifacts.map((a) => a.id));
    expect(backupFake.filesOn(spot.host, remoteDir)).toHaveLength(4);

    const summary = await composed.backup.service.backupSummaryOf({
      projectId: spot.projectId,
      serverId: spot.serverId,
      bindingId: spot.bindingId,
    });
    expect(summary.count).toBe(4);
    expect(summary.lastFailedAt).not.toBe("");
    expect(Date.parse(summary.lastFailedAt)).toBeGreaterThan(Date.parse(summary.latestAt));
  }, 90_000);
});

describe("终态归类、重启持久、Track P6 出口、审计事件与删工程不阻塞（BK-12、BK-15、BK-16、BK-17）", () => {
  it("partial 终态、事件带 traceId、重启后历史仍在、listLatestRetainedArtifacts 滤除 registry、删工程不被历史阻塞", async () => {
    const spot = await deploySpot(composed, join(rootDir, "projects"), "bk-partial");

    // 1. 半成半败 -> partial（data/app.db 成功，files/pdfs 失败）
    time.tick(60_000);
    backupFake.script.push({
      host: spot.host,
      script: "backup",
      declaredPath: "files/pdfs",
      outcome: "permission",
      times: 1,
    });
    const partialRun = await triggerAndWait(
      composed,
      { scope: "projects", bindingId: spot.bindingId },
      "req-partial-1",
    );
    expect(partialRun.status).toBe("partial");
    expect(partialRun.succeededCount).toBe(1);
    expect(partialRun.failedCount).toBe(1);

    const partialEvents = await db().execute(
      sql`select type, subject, payload, trace_id from events where source = 'backup' and subject = ${partialRun.id} order by id`,
    );
    const evRows = partialEvents.rows as Array<{
      type: string;
      subject: string;
      payload: Record<string, unknown>;
      trace_id: string | null;
    }>;
    expect(evRows.map((e) => e.type)).toEqual(["backup.run.started", "backup.run.partial"]);
    expect(evRows.every((e) => e.trace_id === "req-partial-1")).toBe(true);

    // 2. 全范围跑一次（含 registry 快照）-> 验证 BK-17 滤除 registry
    time.tick(60_000);
    const allRun = await triggerAndWait(composed, { scope: "all" });
    expect(allRun.status).toBe("succeeded");
    const drArtifacts = await composed.backup.service.listLatestRetainedArtifacts();
    expect(drArtifacts.length).toBeGreaterThan(0);
    expect(drArtifacts.some((a) => a.targetKind === "registry")).toBe(false);
    expect(drArtifacts.every((a) => a.bindingId !== null && a.status === "retained")).toBe(true);

    // 3. 模拟重启装配：历史 runs 与 status 原样可读（BK-12）
    const rebooted = await composeApp({
      db: db(),
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot: join(rootDir, "projects"),
      projectDocsRoot: join(rootDir, "docs"),
      dataDir: join(rootDir, "data"),
      backupRoot: join(rootDir, "backups"),
      now: time.now,
      backup: { tuning: { autoEnabled: false } },
    });
    try {
      const runsAfterReboot = (await call(rebooted.app, BACKUPS.runs, { cookie: chiefCookie }))
        .body as { runs: BackupRunShape[] };
      expect(
        runsAfterReboot.runs.some((r) => r.id === partialRun.id && r.status === "partial"),
      ).toBe(true);
    } finally {
      await rebooted.backup.service.shutdown();
      await rebooted.dataMap.service.shutdown();
      await rebooted.deploy.service.shutdown();
      await rebooted.servers.service.shutdown();
      await rebooted.queue.service.shutdown();
      await rebooted.sessions.service.shutdown();
    }

    // 4. 停用并删除绑定与工程：不被备份表外键阻塞，历史仍在，活跃 status.bindings 不再含该绑定（BK-15）
    expect(
      (
        await call(composed.app, DEPLOY.disable(spot.bindingId), {
          method: "POST",
          cookie: chiefCookie,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(composed.app, DEPLOY.binding(spot.bindingId), {
          method: "DELETE",
          cookie: chiefCookie,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(composed.app, `${PROJECTS.list}/${spot.projectId}`, {
          method: "DELETE",
          cookie: chiefCookie,
        })
      ).status,
    ).toBe(200);

    const statusAfterDel = (await call(composed.app, BACKUPS.status, { cookie: chiefCookie }))
      .body as BackupStatusShape;
    expect(statusAfterDel.bindings.some((b) => b.bindingId === spot.bindingId)).toBe(false);

    const histArtifacts = (
      await call(composed.app, `${BACKUPS.artifacts}?bindingId=${spot.bindingId}`, {
        cookie: chiefCookie,
      })
    ).body as BackupArtifactListShape;
    expect(histArtifacts.artifacts.length).toBeGreaterThan(0);
  }, 120_000);

  it("仓储写后抛错时事务回滚，事件表不多一条（规格 BK-16）", async () => {
    const realRepo = createBackupRepo();
    const throwingRepo = {
      ...realRepo,
      async insertRun(
        tx: Parameters<typeof realRepo.insertRun>[0],
        row: Parameters<typeof realRepo.insertRun>[1],
      ) {
        await realRepo.insertRun(tx, row);
        throw new Error("simulated post-write failure");
      },
    };
    const countEvents = async (): Promise<number> => {
      const r = await db().execute(
        sql`select count(*)::int as n from events where source = 'backup'`,
      );
      return (r.rows as Array<{ n: number }>)[0]?.n ?? 0;
    };
    const before = await countEvents();
    const local = await composeApp({
      db: db(),
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot: join(rootDir, "projects"),
      projectDocsRoot: join(rootDir, "docs"),
      dataDir: join(rootDir, "data"),
      backupRoot: join(rootDir, "backups"),
      backup: { repo: throwingRepo, tuning: { autoEnabled: false } },
    });
    try {
      await expect(
        local.backup.service.startRun("11111111-1111-4111-8111-111111111111", {
          scope: "registry",
        }),
      ).rejects.toThrow(/simulated post-write failure/);
      expect(await countEvents()).toBe(before);
    } finally {
      await local.backup.service.shutdown();
      await local.dataMap.service.shutdown();
      await local.deploy.service.shutdown();
      await local.servers.service.shutdown();
      await local.queue.service.shutdown();
      await local.sessions.service.shutdown();
    }
  }, 60_000);
});
