import { createFakeBackupServer } from "@nexus/backup";
import { createFakeDataServer } from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import { createFakeServerExecutor } from "@nexus/deploy";
import {
  createCosAdapter,
  startFakeCosServer,
  type DrRunDetailShape,
  type DrRunShape,
  type DrStatusShape,
} from "@nexus/dr-extension";
import { createFakeExecutor } from "@nexus/servers";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import { TWO_PATHS } from "./testing/data-map-stage.ts";
import { APP_ROOT, declaration, DEPLOY, SERVERS } from "./testing/deploy-endpoints.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { call, clock, createTestDatabase, memoryLog } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";
import { TEST_IDENTITY } from "./testing/sandboxes.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 异地容灾分片上传、中止残片清理、并发 409 单飞、实时进度轮询、半败与警线、
 * 前缀隔离与重启持久历史集成测试（规格 DR-10..DR-13）。
 */

const DR = {
  status: "/api/v1/dr/status",
  runs: "/api/v1/dr/runs",
  runDetail: (id: string) => `/api/v1/dr/runs/${id}`,
} as const;
const COS_ID = "AKID-LIFE-001";
const COS_KEY = "SKEY-LIFE-002";

let database: DatabaseHandle;
let rootDir = "";

const db = (): Db => database.db;

async function deployAndBackup(
  app: Composed,
  cookie: string,
  projectsRoot: string,
  prefix: string,
): Promise<void> {
  const projectId = createdId(
    await createProject(app.app, cookie, { slug: fresh(`${prefix}-proj`) }),
  );
  const tmp = await mkdtemp(join(tmpdir(), "nexus-dr-mp-git-"));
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
  await call(app.app, SERVERS.settings(serverId), {
    method: "PUT",
    cookie,
    body: { connection: ownHost(prefix), appRoot: APP_ROOT },
  });
  const bindingId = bindingIdOf(
    await call(app.app, DEPLOY.bindings, { method: "POST", cookie, body: { projectId, serverId } }),
  );
  await call(app.app, DEPLOY.release(bindingId), { method: "POST", cookie });
  await app.deploy.runner.whenIdle();
  await app.dataMap.service.whenIdle();
  expect(
    (
      await call(app.app, "/api/v1/backups/run", {
        method: "POST",
        cookie,
        body: { scope: "projects", bindingId },
      })
    ).status,
  ).toBe(202);
  await app.backup.service.whenIdle();
}

beforeAll(async () => {
  database = await createTestDatabase();
  rootDir = await mkdtemp(join(tmpdir(), "nexus-dr-life-"));
}, 60_000);

afterAll(async () => {
  await database.close();
  if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("分片上传、并发 409、实时进度、中止清理、前缀/警线隔离与重启持久（规格 DR-10..DR-13）", () => {
  it("大文件分片上传 + 单片重试 + 在途进度与 409 单飞 + 终败 AbortMultipartUpload + partial/stale/前缀隔离/重启持久", async () => {
    const projectsRoot = join(rootDir, "mp-projects");
    const dataDir = join(rootDir, "mp-data");
    const stagingRoot = join(rootDir, "mp-staging");
    await mkdir(projectsRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    let releasePart2: (() => void) | undefined;
    let holdPart2 = true;
    let part2TransientFailed = false;
    let failPart3Permanently = false;
    let part2Reached = false;

    const cos = await startFakeCosServer({
      secretId: COS_ID,
      secretKey: COS_KEY,
      async onRequest(_req, res, meta) {
        if (meta.method === "PUT" && meta.query.partNumber === "2") {
          part2Reached = true;
          if (holdPart2) {
            holdPart2 = false;
            await new Promise<void>((resolve) => {
              releasePart2 = resolve;
            });
          }
          if (!part2TransientFailed) {
            part2TransientFailed = true;
            res.writeHead(500, { "content-type": "application/xml" });
            res.end("<Error><Code>InternalError</Code></Error>");
            return true;
          }
        }
        if (failPart3Permanently && meta.method === "PUT" && meta.query.partNumber === "3") {
          res.writeHead(500, { "content-type": "application/xml" });
          res.end("<Error><Code>InternalError</Code></Error>");
          return true;
        }
        return false;
      },
    });

    const time = clock(new Date("2026-12-07T06:00:00.000Z"));
    const timers = queueTimers(time);
    const base = createFakeExecutor({ now: time.now, timers });
    const deployFake = createFakeServerExecutor({ base: base.executor, now: time.now, timers });
    const dataFake = createFakeDataServer({ base: base.executor, now: time.now, timers });
    const backupFake = createFakeBackupServer({
      base: base.executor,
      now: time.now,
      timers,
      script: [{ script: "backup", declaredPath: "files/pdfs", outcome: "ok", sizeBytes: 204_800 }],
    });

    const app = await composeApp({
      db: db(),
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot,
      projectDocsRoot: join(rootDir, "mp-docs"),
      dataDir,
      backupRoot: join(rootDir, "mp-backups"),
      now: time.now,
      deploy: { executor: deployFake.executor, timers },
      dataMap: { executor: dataFake.executor, timers },
      backup: { executor: backupFake.executor, timers, tuning: { autoEnabled: false } },
      drExtension: {
        objectStore: createCosAdapter({
          secretId: COS_ID,
          secretKey: COS_KEY,
          bucket: "dr-mp-bucket",
          region: "ap-shanghai",
          prefix: "prefix-a",
          endpoint: cos.url,
          partSizeBytes: 65_536,
          multipartThresholdBytes: 131_072,
          retryBaseDelayMs: 5,
          now: time.now,
        }),
        stagingRoot,
        tuning: { progressThrottleMs: 0, staleThresholdHours: 168 },
      },
    });

    try {
      const admin = await signIn(db(), app.app, "dr-life-admin", true);
      await deployAndBackup(app, admin.cookie, projectsRoot, "dr-mp");

      // 1. 发起推送并在第 2 片挂起：验证 202、进度轮询与并发 409 dr_already_running
      const startRes = await call(app.app, DR.runs, { method: "POST", cookie: admin.cookie });
      expect(startRes.status).toBe(202);
      const startedRun = (startRes.body as { run: DrRunShape }).run;

      await waitFor("分片 2 到达假 COS", () => part2Reached);

      const conflict = await call(app.app, DR.runs, { method: "POST", cookie: admin.cookie });
      expect(conflict.status).toBe(409);
      expect(conflict.error?.code).toBe("dr_already_running");
      expect(conflict.error?.details).toEqual({ runningRunId: startedRun.id });

      const midDetail = (await call(app.app, DR.runDetail(startedRun.id), { cookie: admin.cookie }))
        .body as DrRunDetailShape;
      expect(midDetail.run.status).toBe("running");
      expect(midDetail.run.completedItems).toBeGreaterThanOrEqual(1);
      expect(midDetail.run.uploadedBytes).toBeGreaterThan(0);
      expect(midDetail.run.currentLabel).not.toBe("");

      releasePart2?.();
      await app.drExtension.service.whenIdle();

      const done = (await call(app.app, DR.runDetail(startedRun.id), { cookie: admin.cookie }))
        .body as DrRunDetailShape;
      expect(done.run).toMatchObject({
        status: "succeeded",
        succeededCount: 2,
        uploadedBytes: 4096 + 204_800,
      });
      expect(cos.activeUploads.size).toBe(0);
      const bigItem = done.items.find((i) => i.sizeBytes === 204_800)!;
      const storedBig = cos.objects.get(
        `prefix-a/artifacts/${bigItem.projectId}/${bigItem.bindingId}/${bigItem.fileName}`,
      );
      expect(storedBig?.body.length).toBe(204_800);
      expect(createHash("sha256").update(storedBig!.body).digest("hex")).toBe(bigItem.sha256);

      // 2. 强制重传并在第 3 片永久 500：触发 AbortMultipartUpload 清理残片 + 终态 partial
      const statusBeforePartial = (await call(app.app, DR.status, { cookie: admin.cookie }))
        .body as DrStatusShape;
      failPart3Permanently = true;
      time.tick(60_000);
      const partialRes = await call(app.app, DR.runs, {
        method: "POST",
        cookie: admin.cookie,
        body: { force: true },
      });
      expect(partialRes.status).toBe(202);
      const partialId = (partialRes.body as { run: DrRunShape }).run.id;
      await app.drExtension.service.whenIdle();
      failPart3Permanently = false;

      const partialDetail = (await call(app.app, DR.runDetail(partialId), { cookie: admin.cookie }))
        .body as DrRunDetailShape;
      expect(partialDetail.run).toMatchObject({
        status: "partial",
        succeededCount: 1,
        failedCount: 1,
      });
      expect(cos.abortedUploads.length).toBeGreaterThanOrEqual(1);
      expect(cos.activeUploads.size).toBe(0);

      // partial 更新 lastFailedAt 但不覆盖 lastSucceededAt；拨表超 168h 变 stale
      const statusAfterPartial = (await call(app.app, DR.status, { cookie: admin.cookie }))
        .body as DrStatusShape;
      expect(statusAfterPartial.lastSucceededAt).toBe(statusBeforePartial.lastSucceededAt);
      expect(statusAfterPartial.lastFailedAt).not.toBe("");
      expect(statusAfterPartial.stale).toBe(false);

      time.tick(168 * 3_600_000 + 1_000);
      expect(
        ((await call(app.app, DR.status, { cookie: admin.cookie })).body as DrStatusShape).stale,
      ).toBe(true);

      // 3. 重建应用实例切换前缀：历史仍持久可读（DR-11），新鲜度按前缀隔离（DR-13）
      const rebooted = await composeApp({
        db: db(),
        log: memoryLog().log,
        version: "9.9.9",
        runtime: "vtest",
        passwordMinLength: 8,
        projectsRoot,
        projectDocsRoot: join(rootDir, "mp-docs"),
        dataDir,
        backupRoot: join(rootDir, "mp-backups"),
        now: time.now,
        backup: { tuning: { autoEnabled: false } },
        drExtension: {
          objectStore: createCosAdapter({
            secretId: COS_ID,
            secretKey: COS_KEY,
            bucket: "dr-mp-bucket",
            region: "ap-shanghai",
            prefix: "prefix-b",
            endpoint: cos.url,
          }),
          stagingRoot,
        },
      });
      try {
        const histRuns = (await call(rebooted.app, DR.runs, { cookie: admin.cookie })).body as {
          runs: DrRunShape[];
        };
        expect(histRuns.runs.some((r) => r.id === startedRun.id && r.status === "succeeded")).toBe(
          true,
        );
        const isoStatus = (await call(rebooted.app, DR.status, { cookie: admin.cookie }))
          .body as DrStatusShape;
        expect(isoStatus).toMatchObject({
          target: { prefix: "prefix-b" },
          lastSucceededAt: "",
          stale: true,
        });
        expect(isoStatus.pendingArtifactCount).toBeGreaterThan(0);
      } finally {
        await shutdownApp(rebooted, { close: async () => undefined });
      }
    } finally {
      releasePart2?.();
      await shutdownApp(app, { close: async () => undefined });
      await cos.close();
    }
  }, 120_000);
});
