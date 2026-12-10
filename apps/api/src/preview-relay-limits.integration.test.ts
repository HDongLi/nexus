import { FAKE_PREVIEW_APP_SCRIPT, type PreviewInstanceView } from "@nexus/preview-relay";
import { projectRepoPath } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, call, createTestDatabase } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";

/**
 * 服务端预览中继单飞互斥、全局并发上限与小端口池复用集成测试（PR-08、PR-09，2026-12-07）。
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
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-lim-git-"));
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

describe("单飞互斥、并发上限与小端口池复用（PR-08、PR-09）", () => {
  it(
    "启动中并发 start/restart 回 409；上限 2 时第 3 工程回 409；停 1 个后恢复 202",
    async () => {
      const db = await createTestDatabase();
      const root = await mkdtemp(join(tmpdir(), "nexus-preview-lim-"));
      const projectsRoot = join(root, "projects");
      const app = await boot({
        db: db.db,
        projectsRoot,
        dataDir: root,
        previewRoot: join(root, "previews"),
        previewRelay: {
          tuning: {
            portMin: 29200,
            portMax: 29201,
            maxInstances: 2,
            healthPollIntervalMs: 50,
            readyTimeoutMs: 10_000,
          },
        },
      });
      try {
        const alice = await signIn(db.db, app.app, "alice");
        const p1 = createdId(await createProject(app.app, alice.cookie, { slug: "cap-1" }));
        const p2 = createdId(await createProject(app.app, alice.cookie, { slug: "cap-2" }));
        const p3 = createdId(await createProject(app.app, alice.cookie, { slug: "cap-3" }));

        await pushPreviewDecl(projectRepoPath(projectsRoot, p1), {
          start: fakeStartCmd("--delay-ms=800 --term-delay-ms=700"),
        });
        await pushPreviewDecl(projectRepoPath(projectsRoot, p2), { start: fakeStartCmd() });
        await pushPreviewDecl(projectRepoPath(projectsRoot, p3), { start: fakeStartCmd() });

        const s1 = await call(app.app, `/api/v1/projects/${p1}/preview/start`, {
          method: "POST",
          cookie: alice.cookie,
          body: {},
        });
        expect(s1.status).toBe(202);

        // 单飞：starting 期间并发 start/restart 回 409 preview_relay_in_flight
        const dupStart = await call(app.app, `/api/v1/projects/${p1}/preview/start`, {
          method: "POST",
          cookie: alice.cookie,
          body: {},
        });
        expect(dupStart.status).toBe(409);
        expect(dupStart.error?.code).toBe("preview_relay_in_flight");

        const dupRestart = await call(app.app, `/api/v1/projects/${p1}/preview/restart`, {
          method: "POST",
          cookie: alice.cookie,
          body: {},
        });
        expect(dupRestart.status).toBe(409);
        expect(dupRestart.error?.code).toBe("preview_relay_in_flight");

        expect(
          (
            await call(app.app, `/api/v1/projects/${p2}/preview/start`, {
              method: "POST",
              cookie: alice.cookie,
              body: {},
            })
          ).status,
        ).toBe(202);

        // 第 3 工程命中 maxInstances=2 -> 409 preview_relay_capacity_reached
        const s3Cap = await call(app.app, `/api/v1/projects/${p3}/preview/start`, {
          method: "POST",
          cookie: alice.cookie,
          body: {},
        });
        expect(s3Cap.status).toBe(409);
        expect(s3Cap.error?.code).toBe("preview_relay_capacity_reached");

        await pollUntil("p1 和 p2 均就绪", async () => {
          const r1 = await call(app.app, `/api/v1/projects/${p1}/preview`, {
            cookie: alice.cookie,
          });
          const r2 = await call(app.app, `/api/v1/projects/${p2}/preview`, {
            cookie: alice.cookie,
          });
          return (
            (r1.body as { preview: PreviewInstanceView }).preview.status === "running" &&
            (r2.body as { preview: PreviewInstanceView }).preview.status === "running"
          );
        });
        const portRows = await db.db.execute(
          sql`select port from preview_instances where port is not null order by port`,
        );
        expect(portRows.rows.map((r) => (r as { port: number }).port)).toEqual([29200, 29201]);

        // 满载 2 槽 2 端口下：p1 旧进程慢退（700ms）时执行 restart 立回 202（≤ 200ms），并发 p3 start 抢不走槽位（PR-07、PR-08/09）
        await pushPreviewDecl(projectRepoPath(projectsRoot, p1), {
          start: fakeStartCmd("--version=restarted"),
        });
        const restartAt = performance.now();
        const [p1Restart, p3Race] = await Promise.all([
          call(app.app, `/api/v1/projects/${p1}/preview/restart`, {
            method: "POST",
            cookie: alice.cookie,
            body: {},
          }),
          call(app.app, `/api/v1/projects/${p3}/preview/start`, {
            method: "POST",
            cookie: alice.cookie,
            body: {},
          }),
        ]);
        const restartElapsed = performance.now() - restartAt;
        expect(p1Restart.status).toBe(202);
        expect(restartElapsed).toBeLessThan(200);
        expect(p3Race.status).toBe(409);
        expect(p3Race.error?.code).toBe("preview_relay_capacity_reached");

        await pollUntil("p1 原地承接端口重启完成", async () => {
          const r1 = await call(app.app, `/api/v1/projects/${p1}/preview`, {
            cookie: alice.cookie,
          });
          return (r1.body as { preview: PreviewInstanceView }).preview.status === "running";
        });

        expect(
          (
            await call(app.app, `/api/v1/projects/${p1}/preview/stop`, {
              method: "POST",
              cookie: alice.cookie,
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await call(app.app, `/api/v1/projects/${p3}/preview/start`, {
              method: "POST",
              cookie: alice.cookie,
              body: {},
            })
          ).status,
        ).toBe(202);
      } finally {
        await app.previewRelay.service.shutdown();
        await db.close();
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    HEAVY,
  );

  it(
    "2 端口小池并发启 2 工程互不撞口，第 3 工程回 503 且不留半截记录，停 1 个后端口可复分配",
    async () => {
      const db = await createTestDatabase();
      const root = await mkdtemp(join(tmpdir(), "nexus-preview-ports-"));
      const projectsRoot = join(root, "projects");
      const app = await boot({
        db: db.db,
        projectsRoot,
        dataDir: root,
        previewRoot: join(root, "previews"),
        previewRelay: {
          tuning: {
            portMin: 29210,
            portMax: 29211,
            maxInstances: 4,
            healthPollIntervalMs: 50,
            readyTimeoutMs: 10_000,
          },
        },
      });
      try {
        const u = await signIn(db.db, app.app, "portuser");
        const ids = await Promise.all(
          ["pp-1", "pp-2", "pp-3"].map(async (slug) => {
            const id = createdId(await createProject(app.app, u.cookie, { slug }));
            await pushPreviewDecl(projectRepoPath(projectsRoot, id), { start: fakeStartCmd() });
            return id;
          }),
        );
        const [r1, r2] = await Promise.all([
          call(app.app, `/api/v1/projects/${ids[0]!}/preview/start`, {
            method: "POST",
            cookie: u.cookie,
            body: {},
          }),
          call(app.app, `/api/v1/projects/${ids[1]!}/preview/start`, {
            method: "POST",
            cookie: u.cookie,
            body: {},
          }),
        ]);
        expect(r1.status).toBe(202);
        expect(r2.status).toBe(202);

        const exhausted = await call(app.app, `/api/v1/projects/${ids[2]!}/preview/start`, {
          method: "POST",
          cookie: u.cookie,
          body: {},
        });
        expect(exhausted.status).toBe(503);
        expect(exhausted.error?.code).toBe("preview_relay_port_exhausted");
        const p3Rows = await db.db.execute(
          sql`select * from preview_instances where project_id = ${ids[2]!}`,
        );
        expect(p3Rows.rows).toHaveLength(0);

        expect(
          (
            await call(app.app, `/api/v1/projects/${ids[0]!}/preview/stop`, {
              method: "POST",
              cookie: u.cookie,
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await call(app.app, `/api/v1/projects/${ids[2]!}/preview/start`, {
              method: "POST",
              cookie: u.cookie,
              body: {},
            })
          ).status,
        ).toBe(202);
      } finally {
        await app.previewRelay.service.shutdown();
        await db.close();
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    HEAVY,
  );
});
