import {
  createFakeBackupServer,
  createPgDumpWriter,
  registryBackupDirOf,
  type BackupArtifactListShape,
  type BackupRunShape,
  type BackupStatusShape,
} from "@nexus/backup";
import { createFakeDataServer, type DataMapShape } from "@nexus/data-map";
import type { DatabaseHandle } from "@nexus/db";
import { createFakeServerExecutor } from "@nexus/deploy";
import { createFakeExecutor } from "@nexus/servers";
import { createFakeClockTimers } from "@nexus/timers";
import { sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import { DATA_MAP, locationOf, projectOf, TWO_PATHS } from "./testing/data-map-stage.ts";
import { APP_ROOT, declaration, DEPLOY, SERVERS } from "./testing/deploy-endpoints.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { call, createTestDatabase, memoryLog } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";
import { TEST_IDENTITY } from "./testing/sandboxes.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 本机 0600 注册表快照、每日 04:33 定时调度、启动对账、优雅关停、26h 新鲜度与 data-map 接线集成测试
 * （规格 BK-09、BK-10、BK-11、BK-13、BK-14）。
 */

const BACKUPS = {
  status: "/api/v1/backups/status",
  artifacts: "/api/v1/backups/artifacts",
  runDetail: (id: string) => `/api/v1/backups/runs/${id}`,
  start: "/api/v1/backups/run",
} as const;

async function waitUntil(
  what: string,
  check: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`等不到「${what}」`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function deployOne(
  app: Composed,
  cookie: string,
  projectsRoot: string,
  prefix: string,
): Promise<{ projectId: string; serverId: string; bindingId: string; host: string }> {
  const projectId = createdId(
    await createProject(app.app, cookie, { slug: fresh(`${prefix}-proj`) }),
  );
  const tmp = await mkdtemp(join(tmpdir(), "nexus-bk-life-git-"));
  try {
    await git(["clone", "-q", join(projectsRoot, `${projectId}.git`), "."], tmp);
    for (const [name, content] of Object.entries({
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
      "README.md": "# test\n",
    })) {
      await mkdir(dirname(join(tmp, name)), { recursive: true });
      await writeFile(join(tmp, name), content, "utf8");
    }
    await git([...TEST_IDENTITY, "add", "-A"], tmp);
    await git([...TEST_IDENTITY, "commit", "-q", "-m", "test commit"], tmp);
    await git(["push", "-q", "origin", "HEAD:main"], tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
  const srvRes = await call(app.app, SERVERS.list, {
    method: "POST",
    cookie,
    body: { name: fresh(`${prefix}-srv`) },
  });
  const serverId = (srvRes.body as { server: { id: string } }).server.id;
  const conn = ownHost(prefix);
  await call(app.app, SERVERS.settings(serverId), {
    method: "PUT",
    cookie,
    body: { connection: conn, appRoot: APP_ROOT },
  });
  const bindingId = bindingIdOf(
    await call(app.app, DEPLOY.bindings, { method: "POST", cookie, body: { projectId, serverId } }),
  );
  await call(app.app, DEPLOY.release(bindingId), { method: "POST", cookie });
  await app.deploy.runner.whenIdle();
  await app.dataMap.service.whenIdle();
  return { projectId, serverId, bindingId, host: conn.host };
}

describe("平台本机 0600 注册表快照与轮换（规格 BK-09）", () => {
  it("0700 目录与 0600 文件、SHA-256 吻合、3 次轮换留 2 份；损坏源失败不删旧份；缺失 pg_dump 如实失败", async () => {
    const database: DatabaseHandle = await createTestDatabase();
    const rootDir = await mkdtemp(join(tmpdir(), "nexus-bk-reg-"));
    const backupRoot = join(rootDir, "backups");
    const { clock, timers } = createFakeClockTimers(new Date("2026-12-06T04:00:00.000Z"));
    let composed: Composed | undefined;

    try {
      const baseOpts = {
        db: database.db,
        log: memoryLog().log,
        version: "9.9.9",
        runtime: "vtest",
        passwordMinLength: 8,
        projectsRoot: join(rootDir, "projects"),
        projectDocsRoot: join(rootDir, "docs"),
        dataDir: join(rootDir, "data"),
        backupRoot,
        now: clock.now,
      };
      const app = await composeApp({
        ...baseOpts,
        backup: { timers, tuning: { autoEnabled: false, registryKeepCount: 2 } },
      });
      composed = app;
      const admin = await signIn(database.db, app.app, "reg-admin", true);

      for (let i = 0; i < 3; i += 1) {
        clock.tick(60_000);
        const r = await call(app.app, BACKUPS.start, {
          method: "POST",
          cookie: admin.cookie,
          body: { scope: "registry" },
        });
        expect(r.status).toBe(202);
        await app.backup.service.whenIdle();
      }

      const regDir = registryBackupDirOf(backupRoot);
      const files = (await readdir(regDir)).filter((f) => !f.startsWith("."));
      expect(files).toHaveLength(2);
      if (process.platform !== "win32") {
        expect((await stat(regDir)).mode & 0o777).toBe(0o700);
        for (const f of files) {
          expect((await stat(join(regDir, f))).mode & 0o777).toBe(0o600);
        }
      }

      const list = (await call(app.app, BACKUPS.artifacts, { cookie: admin.cookie }))
        .body as BackupArtifactListShape;
      expect(list.artifacts).toHaveLength(2);
      for (const art of list.artifacts) {
        const raw = await readFile(join(regDir, art.fileName));
        expect(art.sizeBytes).toBe(raw.length);
        expect(art.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
      }
      await shutdownApp(app, { close: async () => undefined });

      // 注入损坏快照源：失败且既有 2 份好快照完好无损
      const corruptApp = await composeApp({
        ...baseOpts,
        backup: {
          registryWriter: async (req) => {
            await writeFile(req.tmpPath, "{corrupt-json", { mode: 0o600 });
            return { extension: ".json", verifyJson: true };
          },
          tuning: { autoEnabled: false, registryKeepCount: 2 },
        },
      });
      composed = corruptApp;
      clock.tick(60_000);
      const badRun = (
        await call(corruptApp.app, BACKUPS.start, {
          method: "POST",
          cookie: admin.cookie,
          body: { scope: "registry" },
        })
      ).body as { run: BackupRunShape };
      await corruptApp.backup.service.whenIdle();

      const detail = (
        await call(corruptApp.app, BACKUPS.runDetail(badRun.run.id), { cookie: admin.cookie })
      ).body as { run: BackupRunShape; items: Array<{ reason: string }> };
      expect(detail.run.status).toBe("failed");
      expect(detail.items[0]?.reason).toContain("损坏");
      expect((await readdir(regDir)).filter((f) => !f.startsWith("."))).toHaveLength(2);

      // 缺失 pg_dump 工具如实失败
      const missingPgDump = createPgDumpWriter(
        "postgres://u:p@db.example.test:5432/nexus",
        "nonexistent-pg-dump-binary-xyz",
      );
      await expect(
        missingPgDump({
          tmpPath: join(regDir, ".tmp-pgtest"),
          signal: new AbortController().signal,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow(/pg_dump/);
    } finally {
      if (composed !== undefined) await shutdownApp(composed, database);
      else await database.close();
      await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 90_000);
});

describe("定时调度、启动对账、优雅关停、26h 新鲜度与 data-map 接线（BK-10、BK-11、BK-13、BK-14）", () => {
  it("启动对账置 interrupted；04:33 自动备份与重叠跳过；data-map 零执行器调用读真实摘要与失败时刻；shutdown 清定时器并中止挂起命令", async () => {
    const database: DatabaseHandle = await createTestDatabase();
    const rootDir = await mkdtemp(join(tmpdir(), "nexus-bk-life-"));
    const projectsRoot = join(rootDir, "projects");
    const dataDir = join(rootDir, "data");
    await mkdir(projectsRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    // 预插异常退出残留 running 行（BK-11）
    const orphanId = randomUUID();
    await database.db.execute(sql`
      insert into backup_runs (id, trigger, scope, status, created_by_id, started_at)
      values (${orphanId}, 'manual', 'all', 'running', null, now() - interval '1 hour')
    `);

    const start = new Date(2026, 11, 6, 4, 30, 0, 0);
    const { clock, timers } = createFakeClockTimers(start);
    const otherTimers = createFakeClockTimers(start).timers;
    const memLog = memoryLog();
    const base = createFakeExecutor({ now: clock.now, timers: otherTimers });
    const deployFake = createFakeServerExecutor({
      base: base.executor,
      now: clock.now,
      timers: otherTimers,
    });
    const dataFake = createFakeDataServer({
      base: base.executor,
      now: clock.now,
      timers: otherTimers,
    });
    const backupFake = createFakeBackupServer({ base: base.executor, now: clock.now, timers });

    let closed = false;
    const composed = await composeApp({
      db: database.db,
      log: memLog.log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot,
      projectDocsRoot: join(rootDir, "docs"),
      dataDir,
      backupRoot: join(rootDir, "backups"),
      now: clock.now,
      deploy: { executor: deployFake.executor, timers: otherTimers },
      dataMap: { executor: dataFake.executor, timers: otherTimers },
      backup: {
        executor: backupFake.executor,
        timers,
        tuning: { autoEnabled: true, scheduleHour: 4, scheduleMinute: 33, keepCount: 2 },
      },
    });

    try {
      // 1. 启动对账：残留行置 interrupted 并发无 traceId 事件
      const orphan = await composed.backup.service.getRun(orphanId);
      expect(orphan?.run.status).toBe("interrupted");
      expect(orphan?.run.finishedAt).not.toBe("");
      const intEvs = await database.db.execute(
        sql`select type, trace_id from events where source = 'backup' and subject = ${orphanId}`,
      );
      expect(intEvs.rows).toEqual([{ type: "backup.run.interrupted", trace_id: null }]);

      const admin = await signIn(database.db, composed.app, "life-admin", true);
      const spot = await deployOne(composed, admin.cookie, projectsRoot, "bk-dm");

      // 2. 尚未备份时：data-map backup 为 4 键零值（非 null），staleCount === 1
      const mapBefore = (
        await call(composed.app, `${DATA_MAP.root}?projectId=${spot.projectId}`, {
          cookie: admin.cookie,
        })
      ).body as DataMapShape;
      expect(locationOf(projectOf(mapBefore, spot.projectId), spot.bindingId).backup).toEqual({
        count: 0,
        latestAt: "",
        latestSize: 0,
        lastFailedAt: "",
      });
      expect(
        (
          (await call(composed.app, BACKUPS.status, { cookie: admin.cookie }))
            .body as BackupStatusShape
        ).staleCount,
      ).toBe(1);
      expect(timers.pendingCount()).toBe(1);

      // 3. 拨表 3 分钟到 04:33：定时触发运行并自动预约次日（BK-10）
      clock.tick(3 * 60_000);
      await waitUntil("定时备份完成", async () => {
        const runs = await composed.backup.service.listRuns({ limit: 10 });
        return runs.runs.some((r) => r.trigger === "scheduled" && r.status === "succeeded");
      });
      await composed.backup.service.whenIdle();
      expect(timers.pendingCount()).toBe(1);

      // data-map 读真实摘要且执行器调用增量为 0（BK-14）
      const callsBeforeMap = backupFake.calls.length + dataFake.calls.length;
      const mapAfter = (
        await call(composed.app, `${DATA_MAP.root}?projectId=${spot.projectId}`, {
          cookie: admin.cookie,
        })
      ).body as DataMapShape;
      expect(backupFake.calls.length + dataFake.calls.length).toBe(callsBeforeMap);
      const locAfter = locationOf(projectOf(mapAfter, spot.projectId), spot.bindingId);
      expect(locAfter.backup).toMatchObject({
        count: 2,
        latestSize: 4096 + 8192,
        lastFailedAt: "",
      });
      expect(locAfter.backup?.latestAt).not.toBe("");

      // 4. 注入失败后重跑：data-map 出现 lastFailedAt 且 failedBindingCount === 1（BK-13、BK-14）
      clock.tick(60_000);
      backupFake.script.push({ host: spot.host, script: "backup", outcome: "fail", times: 2 });
      expect(
        (
          await call(composed.app, BACKUPS.start, {
            method: "POST",
            cookie: admin.cookie,
            body: { scope: "projects", bindingId: spot.bindingId },
          })
        ).status,
      ).toBe(202);
      await composed.backup.service.whenIdle();
      const mapFailed = (
        await call(composed.app, `${DATA_MAP.root}?projectId=${spot.projectId}`, {
          cookie: admin.cookie,
        })
      ).body as DataMapShape;
      expect(
        locationOf(projectOf(mapFailed, spot.projectId), spot.bindingId).backup?.lastFailedAt,
      ).not.toBe("");
      const statusFailed = (await call(composed.app, BACKUPS.status, { cookie: admin.cookie }))
        .body as BackupStatusShape;
      expect(statusFailed.failedBindingCount).toBe(1);
      expect(statusFailed.staleCount).toBe(0);

      // 5. 挂起手动备份后拨表 26h+1s（跨次日 04:33）：定时跳过记告警且超 26h 标 stale（BK-10、BK-13）
      backupFake.script.push({ host: spot.host, script: "backup", outcome: "hang", times: 1 });
      const callsBeforeHang = backupFake.calls.length;
      expect(
        (
          await call(composed.app, BACKUPS.start, {
            method: "POST",
            cookie: admin.cookie,
            body: { scope: "projects", bindingId: spot.bindingId },
          })
        ).status,
      ).toBe(202);
      await waitFor("手动备份挂起", () => backupFake.calls.length > callsBeforeHang);

      clock.tick(26 * 3_600_000 + 1000);
      await waitFor("重叠跳过告警入日志", () =>
        memLog.entries().some((e) => typeof e.msg === "string" && e.msg.includes("已有运行在途")),
      );
      const statusStale = (await call(composed.app, BACKUPS.status, { cookie: admin.cookie }))
        .body as BackupStatusShape;
      expect(statusStale.staleCount).toBe(1);

      // 6. 关停：清定时器、中止挂起命令（BK-11）
      await shutdownApp(composed, {
        close: async () => {
          await database.close();
          closed = true;
        },
      });
      expect(timers.pendingCount()).toBe(0);
      expect(composed.backup.scheduler.state().scheduled).toBe(false);
    } finally {
      if (!closed) await shutdownApp(composed, database).catch(() => database.close());
      await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);
});
