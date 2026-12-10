import type { DatabaseHandle } from "@nexus/db";
import { FAKE_PREVIEW_APP_SCRIPT, type PreviewInstanceView } from "@nexus/preview-relay";
import { projectRepoPath } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { boot, call, clock, createTestDatabase } from "./testing/kit.ts";
import {
  create as createProject,
  createdId,
  eventuallyDead,
  git,
  signIn,
} from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";

/**
 * 服务端预览中继空闲超时自动回收、启动对账、删工程级联与优雅关停集成测试
 * （PR-15、PR-16，2026-12-07）。
 */

const HEAVY = 90_000;
const q = (value: string): string => JSON.stringify(value);
const fakeStartCmd = (extraArgs = ""): string =>
  `${q(process.execPath)} ${q(FAKE_PREVIEW_APP_SCRIPT)}${extraArgs ? ` ${extraArgs}` : ""}`;

async function pollUntil(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`等不到：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function pushPreviewDecl(repoPath: string, decl: Record<string, unknown>): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-reap-git-"));
  const gitEnv = {
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.test",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.test",
  };
  try {
    await git(["clone", repoPath, work], undefined, gitEnv);
    await writeFile(join(work, "nexus.preview.json"), JSON.stringify(decl), "utf8");
    await git(["add", "-A"], work, gitEnv);
    await git(["commit", "-m", "add preview decl"], work, gitEnv);
    await git(["push", "origin", "HEAD:main"], work, gitEnv);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

describe("空闲续命回收、启动对账、删工程级联与优雅关停（PR-15、PR-16）", () => {
  it(
    "拨表 29 分钟经代理访问续命不被回收；再静置 31 分钟触发清扫自动停机、释口、发事件",
    async () => {
      const db = await createTestDatabase();
      const root = await mkdtemp(join(tmpdir(), "nexus-preview-idle-"));
      const time = clock();
      const timers = queueTimers(time);
      const app = await boot({
        db: db.db,
        clock: time,
        projectsRoot: join(root, "projects"),
        dataDir: root,
        previewRoot: join(root, "previews"),
        previewRelay: {
          timers,
          tuning: {
            portMin: 29220,
            portMax: 29225,
            idleTimeoutMs: 30 * 60_000,
            reapIntervalMs: 60_000,
            healthPollIntervalMs: 50,
            readyTimeoutMs: 10_000,
          },
        },
      });
      try {
        const alice = await signIn(db.db, app.app, "alice");
        const pid = createdId(await createProject(app.app, alice.cookie, { slug: "idle-app" }));
        await pushPreviewDecl(projectRepoPath(join(root, "projects"), pid), {
          start: fakeStartCmd(),
        });
        expect(
          (
            await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
              method: "POST",
              cookie: alice.cookie,
              body: {},
            })
          ).status,
        ).toBe(202);
        await pollUntil("idle-app 就绪", async () => {
          const r = await call(app.app, `/api/v1/projects/${pid}/preview`, {
            cookie: alice.cookie,
          });
          return (r.body as { preview: PreviewInstanceView }).preview.status === "running";
        });

        // 拨表 29 分钟并经代理访问续命 -> 清扫不回收
        time.tick(29 * 60_000);
        expect(
          (await call(app.app, "/preview/idle-app/echo", { cookie: alice.cookie })).status,
        ).toBe(200);
        await app.previewRelay.service.reapOnce();
        const stillRunning = await call(app.app, `/api/v1/projects/${pid}/preview`, {
          cookie: alice.cookie,
        });
        expect((stillRunning.body as { preview: PreviewInstanceView }).preview.status).toBe(
          "running",
        );

        // 再静置 31 分钟触发清扫 -> 自动停止 idle_timeout
        time.tick(31 * 60_000);
        await app.previewRelay.service.reapOnce();
        const afterReap = await call(app.app, `/api/v1/projects/${pid}/preview`, {
          cookie: alice.cookie,
        });
        const view = (afterReap.body as { preview: PreviewInstanceView }).preview;
        expect(view.status).toBe("stopped");
        expect(view.stopReason).toBe("idle_timeout");
        const portCheck = await db.db.execute(
          sql`select port from preview_instances where project_id = ${pid}`,
        );
        expect((portCheck.rows[0] as { port: number | null }).port).toBeNull();
      } finally {
        await app.previewRelay.service.shutdown();
        await db.close();
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    HEAVY,
  );

  it(
    "启动对账清理残留行与孤儿 runs 目录；删工程不阻塞且清扫回收进程；shutdownApp 收进程并清定时器",
    async () => {
      const db: DatabaseHandle = await createTestDatabase();
      let closed = false;
      const root = await mkdtemp(join(tmpdir(), "nexus-preview-reconcile-"));
      const projectsRoot = join(root, "projects");
      const previewRoot = join(root, "previews");
      const time = clock();
      const timers = queueTimers(time);
      const app = await boot({
        db: db.db,
        clock: time,
        projectsRoot,
        dataDir: root,
        previewRoot,
        previewRelay: {
          timers,
          tuning: {
            portMin: 29230,
            portMax: 29239,
            healthPollIntervalMs: 50,
            readyTimeoutMs: 10_000,
            stopGraceMs: 250,
          },
        },
      });
      try {
        const alice = await signIn(db.db, app.app, "alice");

        // 1. 启动对账：残留 running 行归 stopped + 删孤儿 runs/ + 保留 data/
        const recPid = createdId(await createProject(app.app, alice.cookie, { slug: "rec-app" }));
        await db.db.execute(sql`
        insert into preview_instances (project_id, status, phase, target_kind, target_ref, port, updated_at)
        values (${recPid}, 'running', 'healthy', 'branch', 'main', 29235, ${time.now()})
      `);
        await mkdir(join(previewRoot, recPid, "runs", "orphan-run"), { recursive: true });
        await mkdir(join(previewRoot, recPid, "data"), { recursive: true });
        await writeFile(join(previewRoot, recPid, "data", "keep.txt"), "ok", "utf8");

        await app.previewRelay.service.reconcileAtBoot();
        const recView = (
          await call(app.app, `/api/v1/projects/${recPid}/preview`, { cookie: alice.cookie })
        ).body as { preview: PreviewInstanceView };
        expect(recView.preview.status).toBe("stopped");
        expect(recView.preview.stopReason).toBe("platform_restart");
        await expect(access(join(previewRoot, recPid, "runs"))).rejects.toThrow();
        expect(await readFile(join(previewRoot, recPid, "data", "keep.txt"), "utf8")).toBe("ok");

        // 2. 运行中删除工程：不阻塞、代理立回 404、清扫拍杀残留进程并清目录
        const delPid = createdId(await createProject(app.app, alice.cookie, { slug: "del-app" }));
        const delChildFile = join(root, "del-child.pid");
        await pushPreviewDecl(projectRepoPath(projectsRoot, delPid), {
          start: fakeStartCmd(`--spawn-child-pid-file=${q(delChildFile)}`),
        });
        expect(
          (
            await call(app.app, `/api/v1/projects/${delPid}/preview/start`, {
              method: "POST",
              cookie: alice.cookie,
              body: {},
            })
          ).status,
        ).toBe(202);
        await pollUntil("del-app 就绪", async () => {
          const r = await call(app.app, `/api/v1/projects/${delPid}/preview`, {
            cookie: alice.cookie,
          });
          return (r.body as { preview: PreviewInstanceView }).preview.status === "running";
        });
        const delChildPid = Number((await readFile(delChildFile, "utf8")).trim());

        expect(
          (
            await call(app.app, `/api/v1/projects/${delPid}`, {
              method: "DELETE",
              cookie: alice.cookie,
            })
          ).status,
        ).toBe(200);
        expect((await call(app.app, "/preview/del-app/", { cookie: alice.cookie })).status).toBe(
          404,
        );
        await app.previewRelay.service.reapOnce();
        await eventuallyDead(delChildPid, 8_000);
        await expect(access(join(previewRoot, delPid))).rejects.toThrow();

        // 3. shutdownApp 对拒退（忽略 SIGTERM）预览子进程在总帽内完成 SIGKILL 连树收并清零清扫定时器（PR-10/16）
        const sdPid = createdId(await createProject(app.app, alice.cookie, { slug: "sd-prev" }));
        const sdChildFile = join(root, "sd-child.pid");
        await pushPreviewDecl(projectRepoPath(projectsRoot, sdPid), {
          start: fakeStartCmd(`--ignore-sigterm --spawn-child-pid-file=${q(sdChildFile)}`),
        });
        expect(
          (
            await call(app.app, `/api/v1/projects/${sdPid}/preview/start`, {
              method: "POST",
              cookie: alice.cookie,
              body: {},
            })
          ).status,
        ).toBe(202);
        await pollUntil("sd-prev 就绪", async () => {
          const r = await call(app.app, `/api/v1/projects/${sdPid}/preview`, {
            cookie: alice.cookie,
          });
          return (r.body as { preview: PreviewInstanceView }).preview.status === "running";
        });
        const sdChildPid = Number((await readFile(sdChildFile, "utf8")).trim());
        expect(timers.pendingCount()).toBe(1);

        await shutdownApp(app, {
          close: async () => {
            await db.close();
            closed = true;
          },
        });
        // 关停返回当下 SIGKILL 已完成，孙进程无须再等即已死亡
        expect(() => process.kill(sdChildPid, 0)).toThrow();
        expect(timers.pendingCount()).toBe(0);
      } finally {
        await app.previewRelay.service.shutdown();
        if (!closed) await db.close();
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    HEAVY,
  );
});
