import type { DatabaseHandle } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clearTokens,
  createToken,
  gitHttp,
  hashOf,
  listenOnLoopback,
  type Token,
} from "./testing/git-stage.ts";
import { boot, call, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { clearGroups } from "./testing/people.ts";
import {
  clearProjects,
  createdId,
  create,
  HEAVY,
  projectRoots,
  projectsEvents,
  signIn,
  type Roots,
  type Session,
} from "./testing/projects.ts";

/**
 * 推送记事件（规格 GA-21、GA-22、GA-24，2026-12-02）：真的 git 推送之后事件表多一条 `projects.git.pushed`，
 * 带谁、哪个工程、哪个令牌、改了哪些引用；拉取和没完成的推送不记；事件和日志里没有令牌和服务器路径。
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
  await clearGroups(database.db);
  await clearTokens(database.db);
});

const ZERO = "0".repeat(40);
const PUSHED = "projects.git.pushed";
const pushes = () => projectsEvents(database.db, PUSHED);

interface Stage {
  api: TestApp;
  projectId: string;
  alice: Session;
  bob: Session;
  tokens: { alice: Token; bob: Token };
  root: string;
  url(slug: string): string;
  close(): Promise<void>;
}

/** 甲、乙同组（乙看得见甲建的工程），各带一枚令牌；工程 alpha 已建。 */
async function setup(): Promise<Stage> {
  const root = await roots.fresh();
  const api = await boot({ db: database.db, projectsRoot: root });
  const alice = await signIn(database.db, api.app, "alice");
  const bob = await signIn(database.db, api.app, "bob");
  // 乙要看得见甲的工程：管理员建组把两人放进去，再把工程挂上
  const chief = await signIn(database.db, api.app, "chief", true);
  const group = await callGroup(api, chief.cookie, [alice.user.id, bob.user.id]);
  const projectId = createdId(await create(api.app, alice.cookie, { slug: "alpha" }));
  const attach = await call(api.app, `/api/v1/groups/${group}/projects`, {
    method: "PUT",
    cookie: chief.cookie,
    body: { projectIds: [(await projectsOf(api, alice.cookie))[0]?.id] },
  });
  expect(attach.status).toBe(200);
  const tokens = {
    alice: await createToken(api.app, alice.cookie, "alice-git"),
    bob: await createToken(api.app, bob.cookie, "bob-git"),
  };
  const listener = await listenOnLoopback(api.app);
  return {
    api,
    projectId,
    alice,
    bob,
    tokens,
    root,
    url: listener.gitUrl,
    close: () => listener.close(),
  };
}

async function callGroup(api: TestApp, cookie: string, memberIds: string[]): Promise<string> {
  const reply = await call(api.app, "/api/v1/groups", {
    method: "POST",
    cookie,
    body: { name: "dev", memberIds },
  });
  expect(reply.status).toBe(201);
  return (reply.body as { group: { id: string } }).group.id;
}

async function projectsOf(api: TestApp, cookie: string): Promise<Array<{ id: string }>> {
  const reply = await call(api.app, "/api/v1/projects", { cookie });
  return (reply.body as { projects: Array<{ id: string }> }).projects;
}

describe("推送记事件（规格 GA-21）", () => {
  it(
    "乙推送一个提交：事件表多一条，类型、source、subject、traceId、actorId、tokenId 如表；直推成功的 applied 恰是那条、rejected 空",
    async () => {
      const { api, alice, bob, tokens, root, url, close } = await setup();
      try {
        const repo = join(root, "bob");
        const run = (args: string[], cwd: string = repo) =>
          gitHttp(args, cwd, { secret: tokens.bob.secret, work: root });
        const cloned = await run(["clone", "-q", url("alpha"), repo], root);
        expect(cloned.code, cloned.stderr).toBe(0);
        await run(["commit", "-q", "--allow-empty", "-m", "from bob"]);
        const pushLogStart = api.log.entries().length;
        const pushed = await run(["push", "-q", "origin", "main"]);
        expect(pushed.code, `${pushed.stderr}\n${dumpWarnings(api)}`).toBe(0);
        await waitForEvents(1);
        const events = await pushes();
        expect(events).toHaveLength(1);
        const event = events[0];
        const project = (await projectsOf(api, alice.cookie))[0];
        expect(event?.type).toBe(PUSHED);
        expect(event?.source).toBe("projects");
        expect(event?.subject).toBe(project?.id);
        expect(event?.payload).toEqual({
          projectId: project?.id,
          slug: "alpha",
          actorId: bob.user.id,
          tokenId: tokens.bob.id,
          applied: [
            {
              ref: "refs/heads/main",
              before: expect.stringMatching(/^[0-9a-f]{40}$/u),
              after: (await run(["rev-parse", "HEAD"])).stdout.trim(),
            },
          ],
          rejected: [],
        });
        // traceId 是这次推送里 git-receive-pack 那次请求的请求号（写进响应头 x-request-id 的那个）
        const receiveIds = api.log
          .entries()
          .slice(pushLogStart)
          .filter(
            (entry) => entry.msg === "request" && String(entry.path).endsWith("/git-receive-pack"),
          )
          .map((entry) => entry.requestId);
        expect(receiveIds).toHaveLength(1);
        expect(event?.trace_id).toBe(receiveIds[0]);
        expect(Object.keys(event?.payload ?? {}).sort()).toEqual(
          ["actorId", "applied", "projectId", "rejected", "slug", "tokenId"].sort(),
        );
      } finally {
        await close();
      }
    },
    HEAVY,
  );

  it(
    "非快进被拒的推送：rejected 恰是那条、applied 空（照记一次）；删分支的推送：applied 里有它，after 是四十个 0",
    async () => {
      const { projectId, tokens, root, url, close } = await setup();
      try {
        const repo = join(root, "bob");
        const run = (args: string[], cwd: string = repo) =>
          gitHttp(args, cwd, { secret: tokens.bob.secret, work: root });
        await run(["clone", "-q", url("alpha"), repo], root);
        await run(["commit", "-q", "--allow-empty", "-m", "one"]);
        await run(["push", "-q", "origin", "main"]);
        await waitForEvents(1);
        // 服务端拒绝的非快进：裸仓库里设 receive.denyNonFastForwards，客户端不知道，照样发；Git 在服务端拒。
        // （客户端自己看得出非快进，不会发请求，也就没有事件可记。）
        await gitHttp(
          [
            "--git-dir",
            join(root, `${projectId}.git`),
            "config",
            "receive.denyNonFastForwards",
            "true",
          ],
          root,
          { work: root },
        );
        await run(["reset", "-q", "--hard", "HEAD~1"]);
        await run(["commit", "-q", "--allow-empty", "-m", "diverged"]);
        const rejected = await run(["push", "-q", "--force", "origin", "main"]);
        expect(rejected.code).not.toBe(0);
        expect(rejected.stderr).toMatch(/rejected|denied/u);
        await waitForEvents(2);
        const second = (await pushes())[1];
        expect(second?.payload.applied).toEqual([]);
        expect(refsOf(second?.payload.rejected)).toEqual(["refs/heads/main"]);
        // 删分支：先推一个分支上去，再删
        await run(["branch", "feat"]);
        await run(["push", "-q", "origin", "feat"]);
        await waitForEvents(3);
        const feat = (await pushes())[2];
        expect(refsOf(feat?.payload.applied)).toEqual(["refs/heads/feat"]);
        await run(["push", "-q", "origin", ":feat"]);
        await waitForEvents(4);
        const deleted = (await pushes())[3];
        expect(deleted?.payload.applied).toEqual([
          {
            ref: "refs/heads/feat",
            before: (await run(["rev-parse", "HEAD"])).stdout.trim(),
            after: ZERO,
          },
        ]);
      } finally {
        await close();
      }
    },
    HEAVY,
  );
});

describe("拉取和没完成的推送不记（规格 GA-22）", () => {
  it(
    "甲、乙各克隆一次、各拉取一次：事件数不变",
    async () => {
      const { tokens, root, url, close } = await setup();
      try {
        for (const [who, token] of [
          ["alice", tokens.alice],
          ["bob", tokens.bob],
        ] as const) {
          const repo = join(root, who);
          const run = (args: string[], cwd: string = repo) =>
            gitHttp(args, cwd, { secret: token.secret, work: root });
          const cloned = await run(["clone", "-q", url("alpha"), repo], root);
          expect(cloned.code, cloned.stderr).toBe(0);
          expect((await run(["pull", "-q"])).code).toBe(0);
        }
        expect(await pushes()).toEqual([]);
      } finally {
        await close();
      }
    },
    HEAVY,
  );
});

describe("事件与日志不带令牌（规格 GA-24）", () => {
  it(
    "带令牌克隆、推送之后：日志行不含原文和散列串；事件序列化后不含原文、散列串、PROJECTS_ROOT 的值",
    async () => {
      const { api, tokens, root, url, close } = await setup();
      try {
        const repo = join(root, "bob");
        const run = (args: string[], cwd: string = repo) =>
          gitHttp(args, cwd, { secret: tokens.bob.secret, work: root });
        await run(["clone", "-q", url("alpha"), repo], root);
        await run(["commit", "-q", "--allow-empty", "-m", "from bob"]);
        await run(["push", "-q", "origin", "main"]);
        await waitForEvents(1);
        const secrets = [
          tokens.bob.secret,
          hashOf(tokens.bob.secret),
          tokens.alice.secret,
          hashOf(tokens.alice.secret),
        ];
        const logs = JSON.stringify(api.log.entries());
        for (const secret of secrets)
          expect(logs.includes(secret), secret.slice(0, 12)).toBe(false);
        const serialized = JSON.stringify(await pushes());
        for (const secret of secrets)
          expect(serialized.includes(secret), secret.slice(0, 12)).toBe(false);
        for (const form of [root, root.split("\\").join("/")])
          expect(serialized.includes(form), form).toBe(false);
        // 请求照常留痕，只记方法、路径、状态、耗时、请求号：Authorization 头不整条记
        const gitRequests = api.log
          .entries()
          .filter((entry) => entry.msg === "request" && String(entry.path).startsWith("/git/"));
        expect(gitRequests.length).toBeGreaterThanOrEqual(3);
        for (const entry of gitRequests) {
          expect(Object.keys(entry)).not.toContain("headers");
          expect(JSON.stringify(entry)).not.toContain("Basic ");
          expect(JSON.stringify(entry)).not.toContain("Bearer ");
        }
      } finally {
        await close();
      }
    },
    HEAVY,
  );
});

/** 目标引用清单里的引用名（payload 里的 `applied`、`rejected`）。 */
function refsOf(list: unknown): string[] {
  return (list as Array<{ ref: string }>).map((item) => item.ref);
}

/** 事件在响应之后发：等它落库。 */
async function waitForEvents(count: number): Promise<void> {
  const deadline = performance.now() + 5_000;
  while ((await pushes()).length < count) {
    if (performance.now() > deadline) throw new Error(`等不到第 ${String(count)} 条推送事件`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
