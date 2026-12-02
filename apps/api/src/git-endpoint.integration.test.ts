import type { DatabaseHandle } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createToken, gitHttp, listenOnLoopback } from "./testing/git-stage.ts";
import { boot, call, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import {
  clearProjects,
  createdId,
  create,
  HEAVY,
  projectRoots,
  signIn,
  type Roots,
  type Session,
} from "./testing/projects.ts";

/**
 * 真的 git 客户端经端点克隆、拉取、推送（规格 GA-01、GA-04、GA-14，任务卡验收第 1 条，2026-12-02）：
 * 内存库 → 真路由 → 真监听 → 真的 `git http-backend` → 临时目录里的裸仓库。
 * 推送之后工程详情的 head 跟着变。起真进程的用例给显式超时（HEAVY）。
 */

let database: DatabaseHandle;
let roots: Roots;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
});

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearProjects(database.db);
});

const HEAD = async (app: TestApp["app"], cookie: string, id: string) =>
  (await call(app, `/api/v1/projects/${id}`, { cookie })).body as {
    project: { head: { commitId: string; subject: string } };
  };

describe("克隆地址（规格 GA-01）", () => {
  it(
    "新建工程后用真的 git 克隆 /git/<短名>.git：成功，提交数是 1，当前分支是 main；推送之后工程详情的 head 跟着变",
    async () => {
      const root = await roots.fresh();
      const api = await boot({ db: database.db, projectsRoot: root });
      const alice = await signIn(database.db, api.app, "alice");
      const token = await createToken(api.app, alice.cookie, "laptop");
      const projectId = createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
      const listener = await listenOnLoopback(api.app);
      try {
        const repo = join(root, "clone-alpha");
        const cloned = await gitHttp(["clone", "-q", listener.gitUrl("alpha"), repo], root, {
          secret: token.secret,
          work: root,
        });
        expect(cloned.code, `${cloned.stderr}\n${dumpWarnings(api)}`).toBe(0);
        const count = await gitHttp(["rev-list", "--count", "HEAD"], repo, { work: root });
        expect(count.stdout.trim()).toBe("1");
        const branch = await gitHttp(["rev-parse", "--abbrev-ref", "HEAD"], repo, { work: root });
        expect(branch.stdout.trim()).toBe("main");
        const before = await HEAD(api.app, alice.cookie, projectId);
        expect(before.project.head.commitId).toMatch(/^[0-9a-f]{40}$/u);

        await gitHttp(["commit", "-q", "--allow-empty", "-m", "from laptop"], repo, { work: root });
        const pushed = await gitHttp(["push", "-q", "origin", "main"], repo, {
          secret: token.secret,
          work: root,
        });
        expect(pushed.code, `${pushed.stderr}\n${dumpWarnings(api)}`).toBe(0);
        const local = await gitHttp(["rev-parse", "HEAD"], repo, { work: root });
        const after = await HEAD(api.app, alice.cookie, projectId);
        expect(after.project.head.commitId).toBe(local.stdout.trim());
        expect(after.project.head.subject).toBe("from laptop");
        expect(after.project.head.commitId).not.toBe(before.project.head.commitId);
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );
});

describe("协议第 2 版（规格 GA-04）", () => {
  it(
    "-c protocol.version=2 和 =0 各克隆一次都成功、git log 相同；第 2 版克隆之后再拉取一次也成功",
    async () => {
      const root = await roots.fresh();
      const api = await boot({ db: database.db, projectsRoot: root });
      const alice = await signIn(database.db, api.app, "alice");
      const token = await createToken(api.app, alice.cookie, "laptop");
      createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
      const listener = await listenOnLoopback(api.app);
      try {
        const v2 = join(root, "v2");
        const v0 = join(root, "v0");
        for (const [repo, protocol] of [
          [v2, "2"],
          [v0, "0"],
        ] as const) {
          const cloned = await gitHttp(["clone", "-q", listener.gitUrl("alpha"), repo], root, {
            secret: token.secret,
            protocol,
            work: root,
          });
          expect(cloned.code, `${cloned.stderr}\n${dumpWarnings(api)}`).toBe(0);
        }
        const logV2 = await gitHttp(["log", "--format=%H %s"], v2, { work: root });
        const logV0 = await gitHttp(["log", "--format=%H %s"], v0, { work: root });
        expect(logV2.stdout).toBe(logV0.stdout);
        // 第 2 版那份推一个提交，第 0 版那份拉取；再反过来
        await gitHttp(["commit", "-q", "--allow-empty", "-m", "v2 first"], v2, { work: root });
        const pushed = await gitHttp(["push", "-q", "origin", "main"], v2, {
          secret: token.secret,
          protocol: "2",
          work: root,
        });
        expect(pushed.code, pushed.stderr).toBe(0);
        const pulled = await gitHttp(["pull", "-q"], v0, { secret: token.secret, work: root });
        expect(pulled.code, pulled.stderr).toBe(0);
        const pulled2 = await gitHttp(["pull", "-q"], v2, {
          secret: token.secret,
          protocol: "2",
          work: root,
        });
        expect(pulled2.code, pulled2.stderr).toBe(0);
        const subject = await gitHttp(["log", "-1", "--format=%s"], v0, { work: root });
        expect(subject.stdout.trim()).toBe("v2 first");
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );
});

describe("不做分支保护（规格 GA-14）", () => {
  it(
    "直接推 main 一个提交、推一个新分支、删这个分支、--force 改写 main：都成功",
    async () => {
      const root = await roots.fresh();
      const api = await boot({ db: database.db, projectsRoot: root });
      const alice: Session = await signIn(database.db, api.app, "alice");
      const token = await createToken(api.app, alice.cookie, "laptop");
      createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
      const listener = await listenOnLoopback(api.app);
      const repo = join(root, "c1");
      const run = (args: string[]) => gitHttp(args, repo, { secret: token.secret, work: root });
      try {
        const cloned = await gitHttp(["clone", "-q", listener.gitUrl("alpha"), repo], root, {
          secret: token.secret,
          work: root,
        });
        expect(cloned.code, cloned.stderr).toBe(0);
        await gitHttp(["commit", "-q", "--allow-empty", "-m", "on main"], repo, { work: root });
        const main = await run(["push", "-q", "origin", "main"]);
        expect(main.code, `${main.stderr}\n${dumpWarnings(api)}`).toBe(0);
        await gitHttp(["branch", "feat"], repo, { work: root });
        const feat = await run(["push", "-q", "origin", "feat"]);
        expect(feat.code, feat.stderr).toBe(0);
        const listed = await run(["ls-remote", "--heads", "origin"]);
        expect(listed.stdout).toContain("refs/heads/feat");
        const deleted = await run(["push", "-q", "origin", ":feat"]);
        expect(deleted.code, deleted.stderr).toBe(0);
        expect((await run(["ls-remote", "--heads", "origin"])).stdout).not.toContain(
          "refs/heads/feat",
        );
        await gitHttp(["commit", "-q", "--allow-empty", "-m", "rewritten"], repo, { work: root });
        await gitHttp(["reset", "-q", "--hard", "HEAD~1"], repo, { work: root });
        await gitHttp(["commit", "-q", "--allow-empty", "-m", "other history"], repo, {
          work: root,
        });
        const forced = await run(["push", "-q", "--force", "origin", "main"]);
        expect(forced.code, `${forced.stderr}\n${dumpWarnings(api)}`).toBe(0);
        const remote = await run(["ls-remote", "origin", "refs/heads/main"]);
        const local = await gitHttp(["rev-parse", "HEAD"], repo, { work: root });
        expect(remote.stdout.trim()).toBe(`${local.stdout.trim()}\trefs/heads/main`);
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );
});
