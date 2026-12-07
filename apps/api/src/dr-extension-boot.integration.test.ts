import {
  createCosAdapter,
  createDrExtensionRepo,
  startFakeCosServer,
  type DrRunDetailShape,
  type DrRunShape,
} from "@nexus/dr-extension";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import { TWO_PATHS } from "./testing/data-map-stage.ts";
import { APP_ROOT, declaration, DEPLOY, SERVERS } from "./testing/deploy-endpoints.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { call, clock, createTestDatabase, memoryLog } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";
import { TEST_IDENTITY } from "./testing/sandboxes.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 异地容灾启动对账、优雅关停 2 秒中止与 SERVERS_EXECUTOR=fake 共享假备份执行器闭环测试
 * （规格 DR-14；设计 P6 §2.5、§2.7）。
 */

const DR = {
  runs: "/api/v1/dr/runs",
  runDetail: (id: string) => `/api/v1/dr/runs/${id}`,
} as const;
const COS_ID = "AKID-BOOT-001";
const COS_KEY = "SKEY-BOOT-002";

async function deployAndBackup(
  app: Composed,
  cookie: string,
  projectsRoot: string,
  prefix: string,
): Promise<void> {
  const projectId = createdId(
    await createProject(app.app, cookie, { slug: fresh(`${prefix}-proj`) }),
  );
  const tmp = await mkdtemp(join(tmpdir(), "nexus-dr-boot-git-"));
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

describe("启动对账、优雅关停与 SERVERS_EXECUTOR=fake 共享执行器闭环（规格 DR-14）", () => {
  it("残留 running 置 interrupted 并清暂存；SERVERS_EXECUTOR=fake 自动共享假备份下载；shutdownApp 在 2 秒内中止在途上传", async () => {
    const ownDb = await createTestDatabase();
    const localRoot = await mkdtemp(join(tmpdir(), "nexus-dr-boot-"));
    const projectsRoot = join(localRoot, "projects");
    const stagingRoot = join(localRoot, "dr-staging");
    await mkdir(projectsRoot, { recursive: true });
    await mkdir(join(stagingRoot, "orphan-run"), { recursive: true });
    await writeFile(join(stagingRoot, "orphan-run", "leftover.tmp"), "stale-bytes");

    const orphanId = randomUUID();
    await ownDb.db.execute(sql`
      insert into dr_runs (id, trigger, provider, target_fingerprint, status, started_at, current_label)
      values (${orphanId}, 'manual', 'cos', 'cos:b:r:p', 'running', now() - interval '1 hour', 'db · data/app.db')
    `);

    let hangPut = false;
    let uploadEntered = false;
    const cos = await startFakeCosServer({
      secretId: COS_ID,
      secretKey: COS_KEY,
      onRequest(_req, _res, meta) {
        if (hangPut && meta.method === "PUT" && meta.objectKey.includes("/artifacts/")) {
          uploadEntered = true;
          return true;
        }
        return false;
      },
    });

    const time = clock(new Date("2026-12-07T09:00:00.000Z"));
    // 故意走真实 SERVERS_EXECUTOR=fake 路径（不手动传 backup.executor / drExtension.executor），验证组合根共享假件
    const app = await composeApp({
      db: ownDb.db,
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot,
      projectDocsRoot: join(localRoot, "docs"),
      dataDir: join(localRoot, "data"),
      backupRoot: join(localRoot, "backups"),
      serversExecutor: "fake",
      now: time.now,
      backup: { tuning: { autoEnabled: false } },
      drExtension: {
        objectStore: createCosAdapter({
          secretId: COS_ID,
          secretKey: COS_KEY,
          bucket: "b",
          region: "r",
          prefix: "p",
          endpoint: cos.url,
          timeoutMs: 30_000,
        }),
        stagingRoot,
      },
    });

    let closed = false;
    try {
      // 1. 启动对账完成：残留行变 interrupted、currentLabel 清空、发无 traceId 事件、暂存残余已清扫
      const orphan = await app.drExtension.service.getRun(orphanId);
      expect(orphan?.run).toMatchObject({ status: "interrupted", currentLabel: "" });
      expect(orphan?.run.finishedAt).not.toBe("");
      expect(await readdir(stagingRoot)).toEqual([]);
      const evs = await ownDb.db.execute(
        sql`select type, trace_id from events where source = 'dr-extension' and subject = ${orphanId}`,
      );
      expect(evs.rows).toEqual([{ type: "dr-extension.run.interrupted", trace_id: null }]);

      // 2. SERVERS_EXECUTOR=fake 自动闭环：备份写确定性字节与真实 sha256，DR 直接拉取校验上传成功
      const admin = await signIn(ownDb.db, app.app, "dr-boot-admin", true);
      await deployAndBackup(app, admin.cookie, projectsRoot, "dr-fake-mode");
      const okStart = await call(app.app, DR.runs, { method: "POST", cookie: admin.cookie });
      expect(okStart.status).toBe(202);
      const okRunId = (okStart.body as { run: DrRunShape }).run.id;
      await app.drExtension.service.whenIdle();
      const okDetail = (await call(app.app, DR.runDetail(okRunId), { cookie: admin.cookie }))
        .body as DrRunDetailShape;
      expect(okDetail.run).toMatchObject({
        status: "succeeded",
        succeededCount: 2,
        failedCount: 0,
      });

      // 2.5 仓储写后抛错时事务回滚，事件表零孤儿事件（规格 DR-18）
      const realRepo = createDrExtensionRepo();
      const throwingRepo = {
        ...realRepo,
        async insertRun(
          tx: Parameters<typeof realRepo.insertRun>[0],
          row: Parameters<typeof realRepo.insertRun>[1],
        ) {
          await realRepo.insertRun(tx, row);
          throw new Error("simulated dr post-write error");
        },
      };
      const countDrEvents = async (): Promise<number> => {
        const r = await ownDb.db.execute(
          sql`select count(*)::int as n from events where source = 'dr-extension'`,
        );
        return (r.rows as Array<{ n: number }>)[0]?.n ?? 0;
      };
      const evBefore = await countDrEvents();
      const rollbackApp = await composeApp({
        db: ownDb.db,
        log: memoryLog().log,
        version: "9.9.9",
        runtime: "vtest",
        passwordMinLength: 8,
        projectsRoot,
        projectDocsRoot: join(localRoot, "docs"),
        dataDir: join(localRoot, "data"),
        backupRoot: join(localRoot, "backups"),
        backup: { tuning: { autoEnabled: false } },
        drExtension: {
          repo: throwingRepo,
          objectStore: createCosAdapter({
            secretId: COS_ID,
            secretKey: COS_KEY,
            bucket: "b",
            region: "r",
            prefix: "p",
            endpoint: cos.url,
          }),
          stagingRoot,
        },
      });
      try {
        await expect(
          rollbackApp.drExtension.service.startRun("11111111-1111-4111-8111-111111111111", {}),
        ).rejects.toThrow(/simulated dr post-write error/);
        expect(await countDrEvents()).toBe(evBefore);
      } finally {
        await shutdownApp(rollbackApp, { close: async () => undefined });
      }

      // 3. 挂起在途上传 → shutdownApp 在 2 秒内干净中止并清扫暂存目录
      hangPut = true;
      const hangStart = await call(app.app, DR.runs, {
        method: "POST",
        cookie: admin.cookie,
        body: { force: true },
      });
      expect(hangStart.status).toBe(202);
      await waitFor("COS 上传已进入挂起", () => uploadEntered);

      const t0 = performance.now();
      await shutdownApp(app, {
        close: async () => {
          await ownDb.close();
          closed = true;
        },
      });
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect(await readdir(stagingRoot)).toEqual([]);
    } finally {
      if (!closed) await shutdownApp(app, ownDb).catch(() => ownDb.close());
      await cos.close();
      await rm(localRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 90_000);
});
