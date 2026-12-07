import { createFakeBackupServer, type BackupRunShape } from "@nexus/backup";
import { createFakeDataServer } from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import { createFakeServerExecutor } from "@nexus/deploy";
import {
  createCosAdapter,
  startFakeCosServer,
  type DrItemShape,
  type DrRunShape,
  type DrStatusShape,
  type FakeCosServer,
} from "@nexus/dr-extension";
import { createFakeExecutor, type Executor } from "@nexus/servers";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
 * 异地容灾核心业务闭环集成测试（规格 DR-05、DR-09..DR-13、DR-18）：
 * 联动 modules/backup（零自动推云 + hasNewerBackup）、本地真实 HTTP 假 COS 单 PUT、
 * HEAD 幂等去重、force 重传、SHA-256 篡改拒传、成功后才修剪、暂存零残留、删工程不阻塞历史与事件回滚。
 */

const DR = {
  status: "/api/v1/dr/status",
  runs: "/api/v1/dr/runs",
  runDetail: (id: string) => `/api/v1/dr/runs/${id}`,
} as const;
const COS_ID = "AKID-RUNS-TEST-001";
const COS_KEY = "SKEY-RUNS-TEST-002";

let database: DatabaseHandle;
let rootDir = "";
let stagingRoot = "";
let cosServer: FakeCosServer;
let composed: Composed;
let time: Clock;
let chiefCookie = "";
let corruptDownload = false;
let failCosPut = false;
let downloadCounter = 0;

const db = (): Db => database.db;

async function deploySpot(projectsRoot: string, prefix: string) {
  const projectId = createdId(
    await createProject(composed.app, chiefCookie, { slug: fresh(`${prefix}-proj`) }),
  );
  const tmp = await mkdtemp(join(tmpdir(), "nexus-dr-git-"));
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
  const srvRes = await call(composed.app, SERVERS.list, {
    method: "POST",
    cookie: chiefCookie,
    body: { name: fresh(`${prefix}-srv`) },
  });
  const serverId = (srvRes.body as { server: { id: string } }).server.id;
  await call(composed.app, SERVERS.settings(serverId), {
    method: "PUT",
    cookie: chiefCookie,
    body: { connection: ownHost(prefix), appRoot: APP_ROOT },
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
  return { projectId, serverId, bindingId };
}

async function runBackupAll(): Promise<BackupRunShape> {
  const res = await call(composed.app, "/api/v1/backups/run", {
    method: "POST",
    cookie: chiefCookie,
    body: { scope: "all" },
  });
  expect(res.status).toBe(202);
  await composed.backup.service.whenIdle();
  return (res.body as { run: BackupRunShape }).run;
}

async function triggerDrAndWait(
  body?: Record<string, unknown>,
  requestId?: string,
): Promise<{ run: DrRunShape; items: DrItemShape[] }> {
  const res = await call(composed.app, DR.runs, {
    method: "POST",
    cookie: chiefCookie,
    ...(body === undefined ? {} : { body }),
    ...(requestId === undefined ? {} : { requestId }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  const started = (res.body as { run: DrRunShape }).run;
  await composed.drExtension.service.whenIdle();
  const detail = await call(composed.app, DR.runDetail(started.id), { cookie: chiefCookie });
  expect(detail.status).toBe(200);
  return detail.body as { run: DrRunShape; items: DrItemShape[] };
}

beforeAll(async () => {
  database = await createTestDatabase();
  rootDir = await mkdtemp(join(tmpdir(), "nexus-dr-runs-"));
  stagingRoot = join(rootDir, "dr-staging");
  const projectsRoot = join(rootDir, "projects");
  const dataDir = join(rootDir, "data");
  await mkdir(projectsRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  cosServer = await startFakeCosServer({
    secretId: COS_ID,
    secretKey: COS_KEY,
    onRequest(_req, res, meta) {
      if (failCosPut && meta.method === "PUT" && meta.objectKey.includes("/artifacts/")) {
        res.writeHead(500, { "content-type": "application/xml" });
        res.end("<Error><Code>InternalError</Code></Error>");
        return true;
      }
      return false;
    },
  });

  time = clock(new Date("2026-12-07T04:00:00.000Z"));
  const timers = queueTimers(time);
  const base = createFakeExecutor({ now: time.now, timers });
  const deployFake = createFakeServerExecutor({ base: base.executor, now: time.now, timers });
  const dataFake = createFakeDataServer({ base: base.executor, now: time.now, timers });
  const backupFake = createFakeBackupServer({ base: base.executor, now: time.now, timers });

  const drExecutor: Executor = {
    get configured() {
      return backupFake.executor.configured;
    },
    run: (t, c, o) => backupFake.executor.run(t, c, o),
    upload: (t, l, r, o) => backupFake.executor.upload(t, l, r, o),
    async download(t, r, l, o) {
      downloadCounter += 1;
      await backupFake.executor.download(t, r, l, o);
      if (corruptDownload) await writeFile(l, Buffer.from("corrupted-bytes"));
    },
  };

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
      tuning: { autoEnabled: false, keepCount: 3, registryKeepCount: 2 },
    },
    drExtension: {
      objectStore: createCosAdapter({
        secretId: COS_ID,
        secretKey: COS_KEY,
        bucket: "dr-runs-bucket",
        region: "ap-shanghai",
        prefix: "nexus-dr",
        endpoint: cosServer.url,
        now: time.now,
      }),
      executor: drExecutor,
      stagingRoot,
      tuning: { keepCopies: 1, staleThresholdHours: 168 },
    },
  });
  chiefCookie = (await signIn(db(), composed.app, "dr-runs-admin", true)).cookie;
}, 90_000);

afterAll(async () => {
  await shutdownApp(composed, database);
  await cosServer.close();
  if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("手动触发、COS 实弹闭环、判重/重传/校验/修剪与事件回滚（规格 DR-05、DR-09..DR-13、DR-18）", () => {
  it("无产物 409、未知工程 404；备份事件零自动推云；单 PUT、HEAD 去重、force 重传、篡改拒传、成功后修剪、删工程留历史", async () => {
    const emptyRes = await call(composed.app, DR.runs, { method: "POST", cookie: chiefCookie });
    expect(emptyRes.status).toBe(409);
    expect(emptyRes.error?.code).toBe("dr_no_artifacts");

    const missingProj = await call(composed.app, DR.runs, {
      method: "POST",
      cookie: chiefCookie,
      body: { projectId: "99999999-9999-4999-8999-999999999999" },
    });
    expect(missingProj.status).toBe(404);

    // 跑完一轮全量备份（含 2 份工程产物 + 1 份 registry 本机快照）：严禁自动推云（DR-09）
    const spot = await deploySpot(join(rootDir, "projects"), "dr-e2e");
    time.tick(60_000);
    await runBackupAll();

    const runsBefore = (await call(composed.app, DR.runs, { cookie: chiefCookie })).body as {
      runs: DrRunShape[];
    };
    expect(runsBefore.runs).toHaveLength(0);
    const beforeStatus = (await call(composed.app, DR.status, { cookie: chiefCookie }))
      .body as DrStatusShape;
    expect(beforeStatus).toMatchObject({
      eligibleArtifactCount: 2,
      pendingArtifactCount: 2,
      hasNewerBackup: true,
      stale: true,
    });
    expect(beforeStatus.latestBackupAt).not.toBe("");

    // 首次手动推云：2 份工程产物落入假 COS、零 registry、manifest/latest 写入、暂存零残留
    time.tick(10_000);
    const first = await triggerDrAndWait(undefined, "req-dr-first");
    expect(first.run).toMatchObject({
      status: "succeeded",
      trigger: "manual",
      succeededCount: 2,
      failedCount: 0,
      skippedCount: 0,
      totalBytes: 4096 + 8192,
      uploadedBytes: 4096 + 8192,
      currentLabel: "",
    });
    expect(first.items).toHaveLength(2);
    const cosKeys = [...cosServer.objects.keys()];
    expect(cosKeys.some((k) => k.includes("registry"))).toBe(false);
    expect(cosKeys).toContain("nexus-dr/latest.json");
    expect(cosKeys.some((k) => k.endsWith("/manifest.json"))).toBe(true);
    for (const item of first.items) {
      const obj = cosServer.objects.get(
        `nexus-dr/artifacts/${item.projectId}/${item.bindingId}/${item.fileName}`,
      );
      expect(obj?.body.length).toBe(item.sizeBytes);
      expect(createHash("sha256").update(obj!.body).digest("hex")).toBe(item.sha256);
    }
    expect(await readdir(stagingRoot)).toEqual([]);

    const evRows = (
      await db().execute(
        sql`select type, trace_id from events where source = 'dr-extension' and subject = ${first.run.id} order by id`,
      )
    ).rows as Array<{ type: string; trace_id: string | null }>;
    expect(evRows).toEqual([
      { type: "dr-extension.run.started", trace_id: "req-dr-first" },
      { type: "dr-extension.run.succeeded", trace_id: "req-dr-first" },
    ]);
    expect((await call(composed.app, DR.status, { cookie: chiefCookie })).body).toMatchObject({
      hasNewerBackup: false,
      pendingArtifactCount: 0,
      stale: false,
    });

    // 二次不带 force：HEAD 幂等跳过，零 SSH 下载；带 force: true 强制重传
    const dlCount = downloadCounter;
    time.tick(10_000);
    const second = await triggerDrAndWait({});
    expect(second.run).toMatchObject({ status: "succeeded", skippedCount: 2, uploadedBytes: 0 });
    expect(downloadCounter).toBe(dlCount);

    time.tick(10_000);
    const forced = await triggerDrAndWait({ force: true });
    expect(forced.run).toMatchObject({ status: "succeeded", succeededCount: 2, skippedCount: 0 });
    expect(downloadCounter).toBe(dlCount + 2);

    // 篡改拉取字节：SHA-256 拒传且旧远端副本完好
    time.tick(60_000);
    await runBackupAll();
    const keysBefore = [...cosServer.objects.keys()].filter((k) => k.includes("/artifacts/"));
    corruptDownload = true;
    const corrupted = await triggerDrAndWait({});
    corruptDownload = false;
    expect(corrupted.run).toMatchObject({ status: "failed", failedCount: 2 });
    expect(corrupted.items.every((i) => i.reason.includes("校验和"))).toBe(true);
    expect([...cosServer.objects.keys()].filter((k) => k.includes("/artifacts/"))).toEqual(
      keysBefore,
    );
    expect(await readdir(stagingRoot)).toEqual([]);

    // 正常推新备份（keepCopies=1）：成功后才修剪旧副本；随后上传失败绝不删好副本
    time.tick(10_000);
    expect((await triggerDrAndWait({})).run.status).toBe("succeeded");
    const keysAfterPrune = [...cosServer.objects.keys()].filter((k) => k.includes("/artifacts/"));
    expect(keysAfterPrune).toHaveLength(2);
    expect(keysAfterPrune).not.toEqual(keysBefore);

    time.tick(60_000);
    await runBackupAll();
    failCosPut = true;
    expect((await triggerDrAndWait({})).run.status).toBe("failed");
    failCosPut = false;
    expect([...cosServer.objects.keys()].filter((k) => k.includes("/artifacts/"))).toEqual(
      keysAfterPrune,
    );

    // 删除绑定与工程不阻塞，历史仍可读（DR-13）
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
    expect(
      (await call(composed.app, DR.runDetail(first.run.id), { cookie: chiefCookie })).status,
    ).toBe(200);
  }, 120_000);
});
