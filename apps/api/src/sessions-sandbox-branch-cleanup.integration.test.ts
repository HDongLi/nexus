import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import type { SessionsRepo } from "@nexus/sessions";
import { createSessionsRepo } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  barePath,
  branchThere,
  commitIn,
  createHarness,
  createSandbox,
  discardSandbox,
  git,
  mergeSandbox,
  mutableGit,
  newProject,
  recordingGit,
  sandboxDirOf,
  sandboxOf,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { stageSessions } from "./testing/sessions.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 清任务分支只许 `update-ref -d refs/heads/<分支>`，不许 `branch -D`（T-0107，2026-12-04）。
 * 为什么：`branch -D` 清配置段时改写裸仓的 config（写 config.lock、改名盖掉），改写的那一瞬恰好起步的 `git log`
 * （工程详情的 readHead）读不了 config、退 128、页面 500——平台次序里唯一动 config 的就是它。审查者的取证在
 * review-11b「范围外的发现」（git 的原话、约 8000 次并发读里 1 次、逐步 stat 定到 branch -D）；复现由审查者做过，
 * 命中窗口是毫秒级，这里不重证，钉的是命令账。三条清分支的路（合入收场、废弃、建沙盒的事务失败退场）各抄一遍
 * 跑过的 git：整趟没有 `branch`；删分支恰有一条 `update-ref -d`、排在摘树之后；裸仓的 refs/heads 里它不在了。
 * 改坏（换回 branch -D）要在三条上都打红。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let app: Awaited<ReturnType<typeof stageSessions>>;
let mutable: ReturnType<typeof mutableGit>;
let h: Harness;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const root = await roots.fresh();
  mutable = mutableGit();
  app = await stageSessions(database.db, root, {
    sandboxQuota: 3,
    git: { git: mutable.runner },
  });
  h = createHarness(database.db, app, root);
}, 30_000);

afterAll(async () => {
  await app.sessions.service.shutdown();
  await roots.removeAll();
  await database.close();
});

async function project(): Promise<Project> {
  return newProject(h, "cleanup");
}

/**
 * 命令账的判法（三条路共用）。改坏「换回 branch -D」：前两条都红——账上多出一条 branch，update-ref -d 少了。
 */
function expectBranchGoneThroughUpdateRef(
  recorded: string[][],
  branch: string,
  what: string,
): void {
  const branchCalls = recorded.filter((args) => args[0] === "branch");
  expect(branchCalls, `${what}：不许跑 git branch（branch -D 改写裸仓的 config，T-0107）`).toEqual(
    [],
  );
  const isDelete = (args: string[]): boolean => args[0] === "update-ref" && args[1] === "-d";
  const deletes = recorded.filter(isDelete);
  expect(deletes, `${what}：删分支的命令；实跑 ${JSON.stringify(recorded)}`).toEqual([
    ["update-ref", "-d", `refs/heads/${branch}`],
  ]);
  // 次序：先摘任务树，再删分支（合入收场的清登记也夹在中间；失败面那条用例按序号钉着同一次序）。
  const removes = recorded.map((args, i) =>
    args[0] === "worktree" && args[1] === "remove" ? i : -1,
  );
  const lastRemove = Math.max(...removes);
  expect(
    lastRemove,
    `${what}：摘任务树那一条；实跑 ${JSON.stringify(recorded)}`,
  ).toBeGreaterThanOrEqual(0);
  expect(recorded.findIndex(isDelete), `${what}：删分支要排在摘树之后`).toBeGreaterThan(lastRemove);
}

/** 裸仓 refs/heads 下的全部分支名（按 git 给的次序）。 */
async function headsOf(harness: Harness, projectId: string): Promise<string[]> {
  const out = await git(
    ["for-each-ref", "--format=%(refname)", "refs/heads"],
    barePath(harness, projectId),
  );
  return out
    .trim()
    .split("\n")
    .filter((line) => line !== "");
}

/** 事务里抛错的仓库桩：insertSandbox 写成之后才抛（行写进去、事务回滚），arm 之后才生效。 */
function armedRepo(): SessionsRepo & { arm(): void; disarm(): void } {
  const real = createSessionsRepo();
  const armed = { v: false };
  const stub: SessionsRepo = {
    ...real,
    insertSandbox(ex, row) {
      const promise = real.insertSandbox(ex, row);
      if (armed.v) {
        return promise.then(() => {
          throw new Error("桩：写入后抛错");
        });
      }
      return promise;
    },
  };
  return Object.assign(stub, {
    arm: (): void => {
      armed.v = true;
    },
    disarm: (): void => {
      armed.v = false;
    },
  });
}

describe("清任务分支的命令（T-0107）：update-ref -d，不许 branch -D", () => {
  it("合入收场：整趟 git 里没有 branch，删分支是 update-ref -d、排在摘树之后；分支不在了", async () => {
    const p = await project();
    const task = "cleanup-merge";
    const sandbox = sandboxOf(await createSandbox(h, p, task));
    await commitIn(sandboxDirOf(h, p.projectId, task), "要合的一笔");
    const recorded: string[][] = [];
    mutable.set(recordingGit(recorded, createGitRunner()));
    let reply: Awaited<ReturnType<typeof mergeSandbox>>;
    try {
      reply = await mergeSandbox(h, p, sandbox.id);
    } finally {
      mutable.set(createGitRunner());
    }
    expect(reply.status).toBe(200);
    const branch = `nexus-task/${task}`;
    expectBranchGoneThroughUpdateRef(recorded, branch, "合入收场");
    expect(await branchThere(h, p.projectId, branch)).toBe(false);
    expect(await headsOf(h, p.projectId)).toEqual(["refs/heads/main"]);
  }, 60_000);

  it("废弃：整趟 git 里没有 branch，删分支是 update-ref -d、排在摘树之后；分支不在了", async () => {
    const p = await project();
    const task = "cleanup-discard";
    const sandbox = sandboxOf(await createSandbox(h, p, task));
    await commitIn(sandboxDirOf(h, p.projectId, task), "没合的一笔");
    const recorded: string[][] = [];
    mutable.set(recordingGit(recorded, createGitRunner()));
    let reply: Awaited<ReturnType<typeof discardSandbox>>;
    try {
      reply = await discardSandbox(h, p, sandbox.id, { force: true });
    } finally {
      mutable.set(createGitRunner());
    }
    expect(reply.status).toBe(200);
    const branch = `nexus-task/${task}`;
    expectBranchGoneThroughUpdateRef(recorded, branch, "废弃");
    expect(await branchThere(h, p.projectId, branch)).toBe(false);
    expect(await headsOf(h, p.projectId)).toEqual(["refs/heads/main"]);
  }, 60_000);

  it("建沙盒的事务失败退场：整趟 git 里没有 branch，删分支是 update-ref -d、排在摘树之后；分支不在了", async () => {
    const stub = armedRepo();
    const boomApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      repo: stub,
      git: { git: mutable.runner },
    });
    try {
      const boomHarness = createHarness(database.db, boomApp, h.root);
      const p = await newProject(boomHarness, "cleanup-rb");
      const recorded: string[][] = [];
      stub.arm();
      mutable.set(recordingGit(recorded, createGitRunner()));
      let reply: Awaited<ReturnType<typeof createSandbox>>;
      try {
        reply = await createSandbox(boomHarness, p, "cleanup-rollback");
      } finally {
        mutable.set(createGitRunner());
        stub.disarm();
      }
      expect(reply.status, dumpWarnings(boomApp)).toBe(500);
      const branch = "nexus-task/cleanup-rollback";
      expectBranchGoneThroughUpdateRef(recorded, branch, "建沙盒的事务失败退场");
      expect(await branchThere(h, p.projectId, branch)).toBe(false);
      expect(await headsOf(h, p.projectId)).toEqual(["refs/heads/main"]);
    } finally {
      await boomApp.sessions.service.shutdown();
    }
  }, 60_000);
});
