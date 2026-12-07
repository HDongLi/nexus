import type { DatabaseHandle } from "@nexus/db";
import {
  FAKE_PREVIEW_APP_SCRIPT,
  createPreviewRelayRepo,
  type PreviewInstanceView,
} from "@nexus/preview-relay";
import { projectRepoPath } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";

/**
 * 服务端预览中继沙盒只读快照、早退失败与事务回滚集成测试（PR-06、PR-07、PR-17，2026-12-07）。
 */

const HEAVY = 90_000;
const q = (value: string): string => JSON.stringify(value);
const fakeStartCmd = (extraArgs = ""): string =>
  `${q(process.execPath)} ${q(FAKE_PREVIEW_APP_SCRIPT)}${extraArgs ? ` ${extraArgs}` : ""}`;

async function pollUntil(label: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`等不到：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function pushFiles(
  repoPath: string,
  branch: string,
  files: Record<string, string>,
): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-sb-git-"));
  const gitEnv = {
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.test",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.test",
  };
  try {
    await git(["clone", repoPath, work], undefined, gitEnv);
    const hasBranch = await git(["ls-remote", "--heads", "origin", branch], work, gitEnv);
    await git(
      hasBranch.trim() !== "" ? ["checkout", branch] : ["checkout", "-b", branch],
      work,
      gitEnv,
    );
    for (const [rel, content] of Object.entries(files)) {
      await writeFile(join(work, rel), content, "utf8");
    }
    await git(["add", "-A"], work, gitEnv);
    await git(["commit", "-m", `update ${branch}`], work, gitEnv);
    const sha = (await git(["rev-parse", "HEAD"], work, gitEnv)).trim();
    await git(["push", "origin", `HEAD:${branch}`], work, gitEnv);
    return sha;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function previewEvents(db: DatabaseHandle["db"], projectId: string) {
  const res = await db.execute(
    sql`select type from events where source = 'preview-relay' and subject = ${projectId} order by id`,
  );
  return res.rows as Array<{ type: string }>;
}

let database: DatabaseHandle;
let root: string;
let projectsRoot: string;
let dataDir: string;
let previewRoot: string;
let app: TestApp;

beforeAll(async () => {
  database = await createTestDatabase();
  root = await mkdtemp(join(tmpdir(), "nexus-preview-sb-"));
  projectsRoot = join(root, "projects");
  dataDir = join(root, "data");
  previewRoot = join(root, "previews");
  app = await boot({
    db: database.db,
    projectsRoot,
    dataDir,
    previewRoot,
    previewRelay: {
      tuning: { portMin: 29121, portMax: 29140, healthPollIntervalMs: 50, readyTimeoutMs: 10_000 },
    },
  });
}, HEAVY);

afterAll(async () => {
  await app.previewRelay.service.shutdown();
  await database.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe("沙盒只读快照、早退失败与事件同事务回滚（PR-06、PR-07、PR-17）", () => {
  it(
    "活跃沙盒只读快照启动；跨工程沙盒 404、已关闭沙盒 409；早退翻 failed；写库抛错事件同事务回滚",
    async () => {
      const alice = await signIn(database.db, app.app, "alice");
      const pid = createdId(await createProject(app.app, alice.cookie, { slug: "sb-app" }));
      const otherPid = createdId(await createProject(app.app, alice.cookie, { slug: "sb-other" }));
      const repoPath = projectRepoPath(projectsRoot, pid);
      const sbBranch = "nexus-task/demo-sb";
      const sbCommit = await pushFiles(repoPath, sbBranch, {
        "nexus.preview.json": JSON.stringify({
          start: fakeStartCmd("--version=sandbox-v1"),
          healthPath: "/api/health",
        }),
      });

      const activeSbId = randomUUID();
      const closedSbId = randomUUID();
      const otherSbId = randomUUID();
      const now = new Date();
      await database.db.execute(sql`
      insert into sandboxes (id, project_id, task, branch, session_id, base_commit, created_at)
      values
        (${activeSbId}, ${pid}, 'demo-sb', ${sbBranch}, ${randomUUID()}, ${sbCommit}, ${now}),
        (${closedSbId}, ${pid}, 'closed-sb', ${sbBranch}, ${randomUUID()}, ${sbCommit}, ${now}),
        (${otherSbId}, ${otherPid}, 'other-sb', ${sbBranch}, ${randomUUID()}, ${sbCommit}, ${now})
    `);
      await database.db.execute(
        sql`update sandboxes set merged_at = ${now} where id = ${closedSbId}`,
      );

      expect(
        (
          await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
            method: "POST",
            cookie: alice.cookie,
            body: { sandboxId: otherSbId },
          })
        ).status,
      ).toBe(404);

      const closed = await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
        method: "POST",
        cookie: alice.cookie,
        body: { sandboxId: closedSbId },
      });
      expect(closed.status).toBe(409);
      expect(closed.error?.code).toBe("preview_relay_sandbox_closed");

      expect(
        (
          await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
            method: "POST",
            cookie: alice.cookie,
            body: { sandboxId: activeSbId },
          })
        ).status,
      ).toBe(202);
      await pollUntil("沙盒预览就绪", async () => {
        const r = await call(app.app, `/api/v1/projects/${pid}/preview`, { cookie: alice.cookie });
        return (r.body as { preview: PreviewInstanceView }).preview.status === "running";
      });
      const page = await call(app.app, "/preview/sb-app/echo", { cookie: alice.cookie });
      expect((page.body as { version: string }).version).toBe("sandbox-v1");

      // 停掉沙盒预览
      expect(
        (
          await call(app.app, `/api/v1/projects/${pid}/preview/stop`, {
            method: "POST",
            cookie: alice.cookie,
          })
        ).status,
      ).toBe(200);

      // 早退崩溃翻 failed 并发 preview-relay.instance.failed
      const crashPid = createdId(await createProject(app.app, alice.cookie, { slug: "crash-app" }));
      await pushFiles(projectRepoPath(projectsRoot, crashPid), "main", {
        "nexus.preview.json": JSON.stringify({
          start: fakeStartCmd("--crash-ms=50 --delay-ms=5000"),
          healthPath: "/api/health",
        }),
      });
      expect(
        (
          await call(app.app, `/api/v1/projects/${crashPid}/preview/start`, {
            method: "POST",
            cookie: alice.cookie,
            body: {},
          })
        ).status,
      ).toBe(202);
      await pollUntil("早退翻 failed", async () => {
        const r = await call(app.app, `/api/v1/projects/${crashPid}/preview`, {
          cookie: alice.cookie,
        });
        return (r.body as { preview: PreviewInstanceView }).preview.status === "failed";
      });
      const crashEvents = await previewEvents(database.db, crashPid);
      expect(crashEvents.map((e) => e.type)).toEqual([
        "preview-relay.instance.starting",
        "preview-relay.instance.failed",
      ]);

      // 事务回滚：仓储抛错时事件与实例行一起回滚（PR-17）
      const baseRepo = createPreviewRelayRepo();
      const failDb = await createTestDatabase();
      try {
        const failApp = await boot({
          db: failDb.db,
          projectsRoot,
          dataDir,
          previewRoot,
          previewRelay: {
            repo: {
              ...baseRepo,
              async upsertStarting(tx, input) {
                await baseRepo.upsertStarting(tx, input);
                throw new Error("simulated_db_failure");
              },
            },
          },
        });
        const u = await signIn(failDb.db, failApp.app, "txuser");
        const txPid = createdId(await createProject(failApp.app, u.cookie, { slug: "tx-app" }));
        await pushFiles(projectRepoPath(projectsRoot, txPid), "main", {
          "nexus.preview.json": JSON.stringify({ start: fakeStartCmd() }),
        });
        const txRes = await call(failApp.app, `/api/v1/projects/${txPid}/preview/start`, {
          method: "POST",
          cookie: u.cookie,
          body: {},
        });
        expect(txRes.status).toBe(500);
        expect(await previewEvents(failDb.db, txPid)).toHaveLength(0);
        await failApp.previewRelay.service.shutdown();
      } finally {
        await failDb.close();
      }
    },
    HEAVY,
  );
});
