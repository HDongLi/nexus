import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import type { SessionsRepo } from "@nexus/sessions";
import { createSessionsRepo } from "@nexus/sessions";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bareMain,
  branchThere,
  commitIn,
  createHarness,
  createSandbox,
  dirThere,
  failingAtGit,
  listSandboxes,
  mergeSandbox,
  mutableGit,
  newProject,
  rawSandboxRow,
  recordingGit,
  sandboxDirOf,
  sandboxOf,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { sessionsEvents, stageSessions } from "./testing/sessions.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 合入的失败面（规格 A-55）：git 执行器换成在第 k 条命令失败的桩，k 取遍合入的每一条——
 * 前置数提交（k=1）按分支不在算；备料与落锤之间的每一条（k=2..6）都是 500 且默认分支一字不动、
 * 没发事件、临时树收干净；收回段的每一条（k=7..10）不影响 200，收不干净的只进日志。
 * 加一条 A-55 的另一道闸：记账的事务炸了，反向落锤把 main 拨回合入前。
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
  return newProject(h, "fail");
}

/** 造一个有一笔未合入提交的沙盒，返回（工程、沙盒、合入前的 main）。 */
async function readyBox(
  task: string,
): Promise<{ p: Project; sandbox: ReturnType<typeof sandboxOf>; head: string }> {
  const p = await project();
  const sandbox = sandboxOf(await createSandbox(h, p, task));
  await commitIn(sandboxDirOf(h, p.projectId, task), `${task} 的一笔`);
  const head = await bareMain(h, p.projectId);
  return { p, sandbox, head };
}

describe("失败桩 k 取遍（A-55）", () => {
  it("k=1（前置数提交的命令失败）：按分支不在算，409 nothing_to_merge，什么都不动", async () => {
    const { p, sandbox, head } = await readyBox("k-one");
    const mergedEvents = (await sessionsEvents(database.db, "sessions.sandbox.merged")).length;
    mutable.set(failingAtGit(1, createGitRunner()));
    try {
      const reply = await mergeSandbox(h, p, sandbox.id);
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("sessions_sandbox_nothing_to_merge");
      expect(await bareMain(h, p.projectId)).toBe(head);
      expect((await sessionsEvents(database.db, "sessions.sandbox.merged")).length).toBe(
        mergedEvents,
      );
    } finally {
      mutable.set(createGitRunner());
    }
  }, 30_000);

  it("k=2..6（备料与落锤之间的每一条）：500 sessions_merge_failed，main 不动、记录不变、没发事件、临时树收干净", async () => {
    for (const k of [2, 3, 4, 5, 6] as const) {
      const { p, sandbox, head } = await readyBox(`k${String(k)}-task`);
      const mergedEvents = (await sessionsEvents(database.db, "sessions.sandbox.merged")).length;
      mutable.set(failingAtGit(k, createGitRunner()));
      try {
        const reply = await mergeSandbox(h, p, sandbox.id);
        expect(reply.status, `k=${String(k)}`).toBe(500);
        expect(reply.error?.code, `k=${String(k)}`).toBe("sessions_merge_failed");
        // main 一个字节没动；记录没变；事件没发；临时树没有残留。
        expect(await bareMain(h, p.projectId), `k=${String(k)}`).toBe(head);
        const row = await rawSandboxRow(database.db, sandbox.id);
        expect(row?.merge_commit, `k=${String(k)}`).toBeNull();
        expect(row?.merged_at, `k=${String(k)}`).toBeNull();
        expect(
          (await sessionsEvents(database.db, "sessions.sandbox.merged")).length,
          `k=${String(k)}`,
        ).toBe(mergedEvents);
        const mergeRoot = await readdir(join(h.root, ".merge")).catch(() => [] as string[]);
        expect(mergeRoot, `k=${String(k)} 的临时树残留在 .merge 下`).toEqual([]);
        // 沙盒还在，状态还是 ready（失败的合入不该留下「没得合」的假象）。
        const list = await listSandboxes(h, p);
        expect(list.sandboxes.find((row) => row.id === sandbox.id)?.state, `k=${String(k)}`).toBe(
          "ready",
        );
      } finally {
        mutable.set(createGitRunner());
      }
    }
  }, 240_000);

  it("k=7..11（收回段的失败）：合入照样 200，收不干净的只记日志（A-54）", async () => {
    // k=8 是数脏树的 status 失败：按脏算，树和分支都留着。k=11 是删分支失败：分支留着。
    // （收回段的次序：7 摘临时树、8 数脏树、9 摘任务树、10 清登记、11 删分支。）
    const expectations: Record<number, { dir: boolean; branch: boolean }> = {
      7: { dir: false, branch: false },
      8: { dir: true, branch: true },
      9: { dir: false, branch: false },
      10: { dir: false, branch: false },
      11: { dir: false, branch: true },
    };
    for (const k of [7, 8, 9, 10, 11] as const) {
      const { p, sandbox } = await readyBox(`reclaim-k${String(k)}`);
      mutable.set(failingAtGit(k, createGitRunner()));
      try {
        const reply = await mergeSandbox(h, p, sandbox.id);
        expect(reply.status, `k=${String(k)}`).toBe(200);
        expect(sandboxOf(reply).state, `k=${String(k)}`).toBe("merged");
        expect(
          await dirThere(sandboxDirOf(h, p.projectId, `reclaim-k${String(k)}`)),
          `k=${String(k)} 工作树`,
        ).toBe(expectations[k]?.dir);
        expect(
          await branchThere(h, p.projectId, `nexus-task/reclaim-k${String(k)}`),
          `k=${String(k)} 分支`,
        ).toBe(expectations[k]?.branch);
      } finally {
        mutable.set(createGitRunner());
      }
    }
  }, 240_000);

  it("记账失败反向拨回（A-55）：事务炸了 main 拨回合入前，没有事件", async () => {
    const real = createSessionsRepo();
    const armed = { v: false };
    const stub: SessionsRepo = {
      ...real,
      updateSandbox(ex, id, patch) {
        if (armed.v) throw new Error("桩：记账处故意失败");
        return real.updateSandbox(ex, id, patch);
      },
    };
    const boomApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      repo: stub,
      git: { git: mutable.runner },
    });
    try {
      const boomHarness: Harness = createHarness(database.db, boomApp, h.root);
      const p = await newProject(boomHarness, "rev");
      const sandbox = sandboxOf(await createSandbox(boomHarness, p, "reverse-task"));
      await commitIn(sandboxDirOf(h, p.projectId, "reverse-task"), "一笔");
      const head = await bareMain(h, p.projectId);
      const mergedEvents = (await sessionsEvents(database.db, "sessions.sandbox.merged")).length;
      armed.v = true;
      // 抄下这一趟合入跑的每条 git 参数：落锤与反向拨回的期望值在这里按参数钉（2026-11-29，审查 D-05）。
      const recorded: string[][] = [];
      mutable.set(recordingGit(recorded, createGitRunner()));
      const reply = await mergeSandbox(boomHarness, p, sandbox.id);
      armed.v = false;
      mutable.set(createGitRunner());
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("sessions_merge_failed");
      // 反向落锤：main 回到合入前；临时树收走；没有 merged 事件；记录没标合入。
      expect(await bareMain(h, p.projectId)).toBe(head);
      // CAS 的两锤都带期望值：正向 [update-ref, refs/heads/main, <新提交>, <合入前的 main>]，
      // 反向 [update-ref, refs/heads/main, <合入前的 main>, <新提交>]。改坏「去掉第三个参数」要在这里打红。
      const refs = recorded.filter((args) => args[0] === "update-ref");
      expect(refs, `落锤与反向拨回各一锤，实跑 ${JSON.stringify(refs)}`).toHaveLength(2);
      const forward = refs[0];
      const reverse = refs[1];
      expect(forward).toEqual(["update-ref", "refs/heads/main", expect.any(String), head]);
      expect(forward?.[2], "新提交不该等于合入前的 main").not.toBe(head);
      expect(reverse).toEqual(["update-ref", "refs/heads/main", head, forward?.[2]]);
      expect(await readdir(join(h.root, ".merge")).catch(() => [] as string[])).toEqual([]);
      expect((await sessionsEvents(database.db, "sessions.sandbox.merged")).length).toBe(
        mergedEvents,
      );
      const row = await rawSandboxRow(database.db, sandbox.id);
      expect(row?.merge_commit).toBeNull();
    } finally {
      await boomApp.sessions.service.shutdown();
    }
  }, 60_000);
});
