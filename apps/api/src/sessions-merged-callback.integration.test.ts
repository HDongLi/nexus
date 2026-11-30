import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import type { SessionsDeps } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bareMain,
  commitIn,
  createHarness,
  createSandbox,
  mergeSandbox,
  newProject,
  recordingGit,
  sandboxDirOf,
  sandboxOf,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { TEST_ASSISTANTS } from "./testing/sessions.ts";
import { boot, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 合入成功那一刻的回调（2026-11-30 第 6 片第二波，设计 06b「自动发布」；规格 RL-53 的快路）。
 * 会话模块的 SessionsDeps 加可省的 onMerged（只增）：在合入的记账事务提交之后调用，带工程编号和合并提交；
 * 回调抛错只记日志，合入照样成功（同规格 A-55 的口径：合入的成败不看它）。组合根把发布模块接进来，这里用记数的桩。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

type Merged = { projectId: string; commit: string };

/** 装一个应用（给了回调就带上）：仓库根和数据目录是临时目录，假助手可用。 */
async function staged(onMerged?: SessionsDeps["onMerged"]): Promise<{ app: TestApp; h: Harness }> {
  const root = await roots.fresh();
  const app = await boot({
    db: database.db,
    projectsRoot: root,
    dataDir: root,
    assistants: TEST_ASSISTANTS,
    ...(onMerged === undefined ? {} : { sessions: { onMerged } }),
  });
  return { app, h: createHarness(database.db, app, root) };
}

/** 建一个工程和带一笔提交的沙盒。 */
async function sandboxWithCommit(h: Harness, task: string): Promise<{ p: Project; id: string }> {
  const p = await newProject(h);
  const sandbox = sandboxOf(await createSandbox(h, p, task));
  await commitIn(sandboxDirOf(h, p.projectId, task), `feat: ${task}`);
  return { p, id: sandbox.id };
}

describe("合入的回调 onMerged", () => {
  it("合入成功：带工程编号和合并提交调一次；合入返回时默认分支已是合并提交", async () => {
    const calls: Merged[] = [];
    const { app, h } = await staged((input) => calls.push(input));
    try {
      const { p, id } = await sandboxWithCommit(h, "notify-ok");
      const reply = await mergeSandbox(h, p, id);
      expect(reply.status).toBe(200);
      const mergeCommit = sandboxOf(reply).mergeCommit;
      expect(await bareMain(h, p.projectId)).toBe(mergeCommit);
      expect(calls).toEqual([{ projectId: p.projectId, commit: mergeCommit }]);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("没合成的（没得合）不调", async () => {
    const calls: Merged[] = [];
    const { app, h } = await staged((input) => calls.push(input));
    try {
      const p = await newProject(h);
      const empty = sandboxOf(await createSandbox(h, p, "notify-empty"));
      const reply = await mergeSandbox(h, p, empty.id);
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("sessions_sandbox_nothing_to_merge");
      expect(calls).toEqual([]);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("回调抛错：合入照样 200、默认分支照旧前进，错误进日志", async () => {
    const { app, h } = await staged(() => {
      throw new Error("发布模块的回调炸了");
    });
    try {
      const { p, id } = await sandboxWithCommit(h, "notify-throws");
      const reply = await mergeSandbox(h, p, id);
      expect(reply.status).toBe(200);
      expect(await bareMain(h, p.projectId)).toBe(sandboxOf(reply).mergeCommit);
      const errors = app.log
        .entries()
        .filter((entry) => entry.level === 50)
        .map((entry) => JSON.stringify(entry));
      expect(
        errors.some((line) => line.includes("回调") && line.includes("发布模块的回调炸了")),
        errors.join("\n"),
      ).toBe(true);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("不接回调时合入照常（可省）", async () => {
    const { app, h } = await staged();
    try {
      const { p, id } = await sandboxWithCommit(h, "notify-absent");
      expect((await mergeSandbox(h, p, id)).status).toBe(200);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("走发布模块那一路（组合根的缺省接线调的是同一个方法）：工程一条绑定也没有时，合入之后发布模块一条 git 也不多发", async () => {
    // 发布模块的快路要先读一次默认分支的最新提交；没有绑定就没有可写的待发布，那一条 git 不该发——
    // 整个应用只有一个 git 执行器，多一条命令会把「第 k 条命令失败」的桩挪位
    // （2026-11-30 集成测试实弹：第 5 片「合入失败面」收回段的 k=7..11 被挪成了 8..12）。
    const record: string[][] = [];
    let arrived: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const root = await roots.fresh();
    const app = await boot({
      db: database.db,
      projectsRoot: root,
      dataDir: root,
      assistants: TEST_ASSISTANTS,
      projects: { git: recordingGit(record, createGitRunner()) },
      // 缺省接线不等待回调；这里调同一个方法、等它落定再断言。
      sessions: {
        onMerged: (input) => {
          void app.deploy.service.onMerged(input.projectId, input.commit).then(
            () => arrived?.(),
            () => arrived?.(),
          );
        },
      },
    });
    const h = createHarness(database.db, app, root);
    try {
      const { p, id } = await sandboxWithCommit(h, "notify-no-binding");
      const before = record.length;
      expect((await mergeSandbox(h, p, id)).status).toBe(200);
      await settled;
      const afterMerge = record.slice(before);
      expect(
        afterMerge.filter((args) => args.includes("--format=%H%n%cI%n%s")),
        afterMerge.map((args) => args.join(" ")).join("\n"),
      ).toEqual([]);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});
