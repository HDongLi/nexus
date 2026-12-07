import type { DatabaseHandle } from "@nexus/db";
import { FAKE_PREVIEW_APP_SCRIPT, type PreviewInstanceView } from "@nexus/preview-relay";
import { projectRepoPath } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import {
  create as createProject,
  createdId,
  eventuallyDead,
  git,
  leaksPath,
  signIn,
} from "./testing/projects.ts";

/**
 * 服务端预览中继主干全生命周期集成测试（PR-04..PR-07、PR-10、PR-11、PR-17，2026-12-07）。
 * 真 PGlite + 真裸仓 + 真 fake-preview-app.ts 子进程。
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
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-git-"));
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
    sql`select type, source, subject, payload, trace_id from events where source = 'preview-relay' and subject = ${projectId} order by id`,
  );
  return res.rows as Array<{
    type: string;
    source: string;
    subject: string;
    payload: Record<string, unknown>;
    trace_id: string | null;
  }>;
}

let database: DatabaseHandle;
let sentinelRoot: string;
let projectsRoot: string;
let dataDir: string;
let previewRoot: string;
let app: TestApp;

beforeAll(async () => {
  database = await createTestDatabase();
  sentinelRoot = await mkdtemp(join(tmpdir(), "sentinel-preview-xyz-"));
  projectsRoot = join(sentinelRoot, "projects");
  dataDir = join(sentinelRoot, "data");
  previewRoot = join(sentinelRoot, "previews");
  app = await boot({
    db: database.db,
    projectsRoot,
    dataDir,
    previewRoot,
    previewRelay: {
      tuning: { portMin: 29100, portMax: 29120, healthPollIntervalMs: 50, readyTimeoutMs: 10_000 },
    },
  });
}, HEAVY);

afterEach(async () => {
  const rows = await database.db.execute(sql`select project_id from preview_instances`);
  const chief = await signIn(database.db, app.app, "chief", true);
  for (const row of rows.rows as Array<{ project_id: string }>) {
    await call(app.app, `/api/v1/projects/${row.project_id}/preview/stop`, {
      method: "POST",
      cookie: chief.cookie,
    });
  }
});

afterAll(async () => {
  await app.previewRelay.service.shutdown();
  await database.close();
  await rm(sentinelRoot, { recursive: true, force: true }).catch(() => undefined);
});

describe("主干全生命周期：启停、白名单环境、连树收、版本核对、重启、日志脱敏与审计事件", () => {
  it(
    "启动 202 → 幂等 200 → 环境变量与孙进程连树收 → 版本核对与重启 → 日志脱敏与零路径泄露",
    async () => {
      const alice = await signIn(database.db, app.app, "alice");
      const bob = await signIn(database.db, app.app, "bob");
      const pid = createdId(await createProject(app.app, alice.cookie, { slug: "life-app" }));
      const repoPath = projectRepoPath(projectsRoot, pid);
      const childPidFile = join(sentinelRoot, "grandchild.pid");

      process.env.NEXUS_SECRET_TEST = "do-not-leak-secret";
      const commit1 = await pushFiles(repoPath, "main", {
        "nexus.deploy.json": JSON.stringify({
          start: fakeStartCmd(
            `--version=v1 --log-line=${q(`boot_dir=${previewRoot} repo=${projectsRoot} data=${dataDir}`)} --spawn-child-pid-file=${q(childPidFile)}`,
          ),
          port: 9999,
          healthPath: "/api/health",
        }),
      });

      const started = await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
        method: "POST",
        cookie: alice.cookie,
        body: {},
        requestId: "req-start-1",
      });
      expect(started.status).toBe(202);
      expect((started.body as { preview: PreviewInstanceView }).preview.status).toBe("starting");

      await pollUntil("预览进入 running", async () => {
        const res = await call(app.app, `/api/v1/projects/${pid}/preview`, {
          cookie: alice.cookie,
        });
        return (res.body as { preview: PreviewInstanceView }).preview.status === "running";
      });

      const detail = await call(app.app, `/api/v1/projects/${pid}/preview`, {
        cookie: alice.cookie,
      });
      const inst = (detail.body as { preview: PreviewInstanceView }).preview;
      expect(inst.status).toBe("running");
      expect(inst.phase).toBe("healthy");
      expect(inst.entryPath).toBe("/preview/life-app/");
      expect(inst.runningCommit).toBe(commit1);
      expect(inst.stale).toBe(false);
      expect(leaksPath(JSON.stringify(detail.body), sentinelRoot)).toBe(false);

      // 抽码目录不含 .git（PR-06）
      const runDirs = await readdir(join(previewRoot, pid, "runs"));
      expect(runDirs.length).toBeGreaterThanOrEqual(1);
      await expect(access(join(previewRoot, pid, "runs", runDirs[0]!, ".git"))).rejects.toThrow();

      // GET /api/v1/previews 仅返回可见工程
      const aliceList = await call(app.app, "/api/v1/previews", { cookie: alice.cookie });
      const bobList = await call(app.app, "/api/v1/previews", { cookie: bob.cookie });
      expect(
        (aliceList.body as { previews: PreviewInstanceView[] }).previews.some(
          (p) => p.projectId === pid,
        ),
      ).toBe(true);
      expect(
        (bobList.body as { previews: PreviewInstanceView[] }).previews.some(
          (p) => p.projectId === pid,
        ),
      ).toBe(false);

      // 同目标同提交重调 start 幂等回 200（PR-07）
      expect(
        (
          await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
            method: "POST",
            cookie: alice.cookie,
            body: {},
          })
        ).status,
      ).toBe(200);

      // 子进程白名单环境变量零泄露（PR-10）
      const echo = await call(app.app, "/preview/life-app/echo", { cookie: alice.cookie });
      expect(echo.status).toBe(200);
      const echoEnv = (echo.body as { env: Record<string, string | undefined> }).env;
      expect(echoEnv.NEXUS_SECRET_TEST).toBeUndefined();
      expect(echoEnv.DATABASE_URL).toBeUndefined();
      expect(echoEnv.HOST).toBe("127.0.0.1");
      expect(echoEnv.NEXUS_PREVIEW_BASE_PATH).toBe("/preview/life-app");
      expect(echoEnv.NEXUS_DATA_ROOT).toBe(join(previewRoot, pid, "data"));
      expect(echoEnv.NEXUS_PREVIEW_PORT).toBe(echoEnv.PORT);
      delete process.env.NEXUS_SECRET_TEST;

      // 异步尾读日志：截断标记 + 哨兵根路径零泄露（PR-04、PR-11）
      const logSmall = await call(app.app, `/api/v1/projects/${pid}/preview/log?tailBytes=32`, {
        cookie: alice.cookie,
      });
      expect(
        (logSmall.body as { log: { truncated: boolean; totalBytes: number } }).log.truncated,
      ).toBe(true);
      const logFull = await call(app.app, `/api/v1/projects/${pid}/preview/log`, {
        cookie: alice.cookie,
      });
      const logText = (logFull.body as { log: { text: string } }).log.text;
      expect(logText).toContain("fake-preview-ready version=v1");
      expect(logText).toContain("<redacted-path>");
      expect(leaksPath(logText, sentinelRoot)).toBe(false);

      // 推新提交 → version-check 标 stale → restart 追平并连树收旧孙进程（PR-10、PR-11）
      const commit2 = await pushFiles(repoPath, "main", {
        "nexus.preview.json": JSON.stringify({
          start: fakeStartCmd("--version=v2"),
          healthPath: "/api/health",
        }),
      });
      const vc = await call(app.app, `/api/v1/projects/${pid}/preview/version-check`, {
        method: "POST",
        cookie: alice.cookie,
      });
      expect(vc.status).toBe(200);
      expect(
        (vc.body as { version: { stale: boolean; runningCommit: string; latestCommit: string } })
          .version,
      ).toMatchObject({ stale: true, runningCommit: commit1, latestCommit: commit2 });

      const staleStart = await call(app.app, `/api/v1/projects/${pid}/preview/start`, {
        method: "POST",
        cookie: alice.cookie,
        body: {},
      });
      expect(staleStart.status).toBe(409);
      expect(staleStart.error?.code).toBe("preview_relay_in_flight");

      const grandchildPid = Number((await readFile(childPidFile, "utf8")).trim());
      const restarted = await call(app.app, `/api/v1/projects/${pid}/preview/restart`, {
        method: "POST",
        cookie: alice.cookie,
        body: {},
      });
      expect(restarted.status).toBe(202);
      await eventuallyDead(grandchildPid, 8_000);

      await pollUntil("重启追平 commit2", async () => {
        const res = await call(app.app, `/api/v1/projects/${pid}/preview`, {
          cookie: alice.cookie,
        });
        const p = (res.body as { preview: PreviewInstanceView }).preview;
        return p.status === "running" && p.runningCommit === commit2;
      });
      const afterRestart = await call(app.app, `/api/v1/projects/${pid}/preview`, {
        cookie: alice.cookie,
      });
      expect((afterRestart.body as { preview: PreviewInstanceView }).preview.stale).toBe(false);

      // stop 与幂等 stop
      expect(
        (
          await call(app.app, `/api/v1/projects/${pid}/preview/stop`, {
            method: "POST",
            cookie: alice.cookie,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await call(app.app, `/api/v1/projects/${pid}/preview/stop`, {
            method: "POST",
            cookie: alice.cookie,
          })
        ).status,
      ).toBe(200);

      // 审计事件序列与零敏感字段/路径泄露（PR-04、PR-17）
      const evs = await previewEvents(database.db, pid);
      expect(evs.map((e) => e.type)).toEqual([
        "preview-relay.instance.starting",
        "preview-relay.instance.started",
        "preview-relay.instance.stopped",
        "preview-relay.instance.starting",
        "preview-relay.instance.started",
        "preview-relay.instance.stopped",
      ]);
      expect(evs[0]?.trace_id).toBe("req-start-1");
      expect(leaksPath(JSON.stringify(evs), sentinelRoot)).toBe(false);
      expect(JSON.stringify(evs)).not.toContain('"port"');
    },
    HEAVY,
  );
});
