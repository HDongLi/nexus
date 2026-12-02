import type { DatabaseHandle } from "@nexus/db";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bareMain,
  branchThere,
  commitIn,
  createHarness,
  createSandbox,
  credentialCount,
  dirThere,
  git,
  listSandboxes,
  mergeSandbox,
  moveMainOnLine,
  mutableGit,
  newProject,
  rawSandboxRow,
  sandboxDirOf,
  sandboxOf,
  SLOW_ASSISTANTS,
  TEST_IDENTITY,
  until,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { SESSIONS, sessionsEvents, stageSessions, TEST_ASSISTANTS } from "./testing/sessions.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 合入协议的正路（规格 A-49…A-54）：前置三查、不快进的合并提交、并发串行、冲突整体撤回 + 派单、
 * 解完再合、合入后收回（脏树不收）。失败面（第 k 条命令失败的桩）在 sessions-sandbox-merge-failures。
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
  return newProject(h);
}

describe("合入（A-49…A-50）", () => {
  it("前置三查（A-49）：零提交、已合入、在忙，都 409 且默认分支不动", async () => {
    const p = await project();
    // 零提交。
    const empty = sandboxOf(await createSandbox(h, p, "pre-empty"));
    const head = await bareMain(h, p.projectId);
    const emptyMerge = await mergeSandbox(h, p, empty.id);
    expect(emptyMerge.status).toBe(409);
    expect(emptyMerge.error?.code).toBe("sessions_sandbox_nothing_to_merge");
    expect(await bareMain(h, p.projectId)).toBe(head);
    // 已合入的再合：409（分支已删）。合入本身动 main 是合法的；再合的 409 一个字节都不许动。
    const committed = sandboxOf(await createSandbox(h, p, "pre-merged"));
    await commitIn(sandboxDirOf(h, p.projectId, "pre-merged"), "要合的一笔");
    expect((await mergeSandbox(h, p, committed.id)).status).toBe(200);
    const headAfterMerge = await bareMain(h, p.projectId);
    const again = await mergeSandbox(h, p, committed.id);
    expect(again.status).toBe(409);
    expect(again.error?.code).toBe("sessions_sandbox_nothing_to_merge");
    expect(await bareMain(h, p.projectId)).toBe(headAfterMerge);

    // 在忙：长回合的代理正在处理（另一个应用，助手是慢的）。
    // 2026-12-02 T-0067：助手清单从库读、库是唯一来路，同一个库上并存的两个应用看到的是同一份——测试现场
    // 「给了清单就先清后灌」，所以这个应用要把 h 还在用的那两条也带上，否则 h 的冲突派单找不到助手。
    const busyApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      assistants: [...TEST_ASSISTANTS, ...SLOW_ASSISTANTS],
      git: { git: mutable.runner },
    });
    try {
      const { projectFor } = await import("./testing/sessions.ts");
      const { cookie, projectId } = await projectFor(database.db, busyApp, "sbx-busy-x");
      const busyProject = { cookie, projectId, slug: "busy" };
      const busyHead = await bareMain(busyHarness(busyApp), projectId);
      // 点名 slow（2026-12-02 T-0067）：清单在库里、两个应用看同一份，默认的那条是 h 的 fake——不点名就用不到慢的。
      const busy = sandboxOf(
        await createSandbox(busyHarness(busyApp), busyProject, "busy-task", { assistant: "slow" }),
      );
      const sent = await busyApp.app.request(SESSIONS.messages(projectId, busy.sessionId), {
        method: "POST",
        headers: { cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify({ text: "干起来" }),
      });
      expect(sent.status).toBe(201);
      await until(database.db, "代理进长回合", async () => {
        const fresh = await busyApp.app.request(SESSIONS.session(projectId, busy.sessionId), {
          headers: { cookie, host: "127.0.0.1:4261" },
        });
        return ((await fresh.json()) as { session: { working: boolean } }).session.working;
      });
      const busyMerge = await mergeSandbox(busyHarness(busyApp), busyProject, busy.id);
      expect(busyMerge.status).toBe(409);
      expect(busyMerge.error?.code).toBe("sessions_sandbox_busy");
      // 在忙的沙盒也拿不到默认分支的一个字节。
      expect(await bareMain(busyHarness(busyApp), projectId)).toBe(busyHead);
    } finally {
      await busyApp.sessions.service.shutdown();
    }
  }, 60_000);

  it("合入（A-50）：不快进的合并提交、固定身份与说明；收回树和分支；事件与凭据", async () => {
    const p = await project();
    const before = await bareMain(h, p.projectId);
    const sandbox = sandboxOf(await createSandbox(h, p, "feature"));
    const dir = sandboxDirOf(h, p.projectId, "feature");
    await writeFile(join(dir, "feature.txt"), "做了什么\n", "utf8");
    await commitIn(dir, "feat: 加一个功能");
    expect(await credentialCount(database.db, sandbox.sessionId)).toBeGreaterThan(0);
    // 合入前记下任务分支的提交号：合入后它该是合并提交的第二父。
    const taskCommit = (
      await git(["rev-parse", "nexus-task/feature"], join(h.root, `${p.projectId}.git`))
    ).trim();

    const reply = await mergeSandbox(h, p, sandbox.id);
    expect(reply.status).toBe(200);
    const view = sandboxOf(reply);
    expect(view.state).toBe("merged");
    expect(view.mergeCommit).not.toBeNull();
    expect(view.mergedAt).not.toBeNull();
    expect(view.ahead).toBeNull();

    // 裸仓：main 的最新提交是合并提交，说明、作者、提交者都照设计；两个父分别是旧 main 和任务分支。
    const after = await bareMain(h, p.projectId);
    expect(after).not.toBe(before);
    const log = await git(
      ["log", "--format=%s|%an|%ce|-|%P", "-1", "refs/heads/main"],
      join(h.root, `${p.projectId}.git`),
    );
    const fields = log.trim().split("|");
    expect(fields.slice(0, 4).join("|")).toBe(
      `sandbox(${p.slug}): 合入任务沙盒 feature|nexus|nexus@localhost|-`,
    );
    // 两个父：不快进。第一父是合入前的 main，第二父是任务分支的提交。
    // 不在 git log 的输出里找任务提交的标题：log -2 只走第一父那条线，任务分支是第二父，
    // 遍历顺序因平台而异（2026-11-29 CI 实弹：Linux 上稳定红，Windows 上碰巧绿）。
    const parents = (fields[4] ?? "").split(" ");
    expect(parents).toHaveLength(2);
    expect(parents[0]).toBe(before);
    expect(parents[1]).toBe(taskCommit);
    // 收回：目录不在、分支不在、会话 stopped、凭据删行。
    expect(await dirThere(dir)).toBe(false);
    expect(await branchThere(h, p.projectId, "nexus-task/feature")).toBe(false);
    const sessionRes = await app.app.request(SESSIONS.session(p.projectId, sandbox.sessionId), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    expect(((await sessionRes.json()) as { session: { status: string } }).session.status).toBe(
      "stopped",
    );
    expect(await credentialCount(database.db, sandbox.sessionId)).toBe(0);
    // 事件：sandbox.merged。
    const events = await sessionsEvents(database.db, "sessions.sandbox.merged");
    const merged = events.find((row) => row.subject === sandbox.id);
    expect(Object.keys(merged?.payload ?? {}).sort()).toEqual(
      ["actorId", "commits", "mergeCommit", "projectId", "sandboxId", "task"].sort(),
    );
    expect(((merged?.payload ?? {}) as Record<string, unknown>).mergeCommit).toBe(view.mergeCommit);
    // 已合入是终点：会话不能再启动（A-54）。
    const start = await app.app.request(SESSIONS.start(p.projectId, sandbox.sessionId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(start.status).toBe(409);
    expect(((await start.json()) as { error: { code: string } }).error.code).toBe(
      "sessions_sandbox_closed",
    );
  }, 60_000);

  it("并发合入同一工程的两个沙盒：都 200，两个合并提交依次相连（A-50 的串行）", async () => {
    const p = await project();
    const one = sandboxOf(await createSandbox(h, p, "race-one"));
    const two = sandboxOf(await createSandbox(h, p, "race-two"));
    await commitIn(sandboxDirOf(h, p.projectId, "race-one"), "一笔");
    await commitIn(sandboxDirOf(h, p.projectId, "race-two"), "另一笔");
    const [first, second] = await Promise.all([
      mergeSandbox(h, p, one.id),
      mergeSandbox(h, p, two.id),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const log = await git(
      ["log", "--format=%H|%P", "-2", "refs/heads/main"],
      join(h.root, `${p.projectId}.git`),
    );
    const [newer, older] = log
      .trim()
      .split("\n")
      .map((line) => line.split("|"));
    // 依次相连：第二个合并提交的第一父就是第一个合并提交。
    expect(newer?.[1]?.split(" ")).toHaveLength(2);
    expect(older?.[1]?.split(" ")).toHaveLength(2);
    expect(newer?.[1]?.split(" ")[0]).toBe(older?.[0]);
  }, 60_000);

  it("脏树不收（A-54）：合入成了但工作树和分支都留着，清单里 merged 带 dirty 标记", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "dirty-merge"));
    const dir = sandboxDirOf(h, p.projectId, "dirty-merge");
    await commitIn(dir, "干净的一笔");
    await writeFile(join(dir, "uncommitted.txt"), "没收尾的活", "utf8");
    expect((await mergeSandbox(h, p, sandbox.id)).status).toBe(200);
    expect(await dirThere(dir)).toBe(true);
    expect(await branchThere(h, p.projectId, "nexus-task/dirty-merge")).toBe(true);
    const list = await listSandboxes(h, p);
    const view = list.sandboxes.find((row) => row.id === sandbox.id);
    expect(view?.state).toBe("merged");
    expect(view?.dirty).toBe(true);
    // 它的会话同样不能再启动。
    const start = await app.app.request(SESSIONS.start(p.projectId, sandbox.sessionId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(start.status).toBe(409);
  }, 60_000);
});

describe("冲突（A-51…A-53）", () => {
  it("撞冲突：整体撤回、默认分支不动、派固定指令、回 409；解完再合干净通过", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "clash"));
    const dir = sandboxDirOf(h, p.projectId, "clash");
    await writeFile(join(dir, "README.md"), "# 沙盒这边的标题\n", "utf8");
    await commitIn(dir, "改标题（沙盒）");
    await moveMainOnLine(h, p, "主干那边的标题");
    // 冲突要验的是「合入这一个动作没动 main」：比对基线取推进之后的（推进是测试自己做的）。
    const headAfterMove = await bareMain(h, p.projectId);

    const reply = await mergeSandbox(h, p, sandbox.id);
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("sessions_sandbox_conflict");
    expect(reply.error?.details?.commits).toBe(1);
    // 默认分支一个提交都没动；盘上没有半截合并。
    expect(await bareMain(h, p.projectId)).toBe(headAfterMove);
    expect(await dirThere(join(h.root, ".merge", sandbox.id))).toBe(false);
    const row = await rawSandboxRow(database.db, sandbox.id);
    expect(row?.last_conflict_at).not.toBeNull();
    // 事件：conflicted，resolveDispatched 为真。
    const events = await sessionsEvents(database.db, "sessions.sandbox.conflicted");
    const conflicted = events.find((row2) => row2.subject === sandbox.id);
    expect(Object.keys(conflicted?.payload ?? {}).sort()).toEqual(
      ["actorId", "commits", "projectId", "resolveDispatched", "sandboxId", "task"].sort(),
    );
    expect(((conflicted?.payload ?? {}) as Record<string, unknown>).resolveDispatched).toBe(true);
    // 轨迹多一条 senderId 为空的 user 条目，文本是那段固定指令；假助手收到并回了话。
    const readEntries = async (): Promise<
      Array<{ kind: string; text: string; senderId: string | null }>
    > => {
      const transcript = await app.app.request(
        `${SESSIONS.transcript(p.projectId, sandbox.sessionId)}?limit=100`,
        { headers: { cookie: p.cookie, host: "127.0.0.1:4261" } },
      );
      return (
        (await transcript.json()) as {
          entries: Array<{ kind: string; text: string; senderId: string | null }>;
        }
      ).entries;
    };
    const dispatch = (await readEntries()).find(
      (row2) =>
        row2.kind === "user" &&
        row2.senderId === null &&
        row2.text.includes("把默认分支并进自己的分支"),
    );
    expect(dispatch?.text).toContain("不推送");
    await until(database.db, "假助手把指令原话回了（收到指令的证据）", async () => {
      const all = await readEntries();
      return all.some(
        (row2) => row2.kind === "assistant" && row2.text.includes("把默认分支并进自己的分支"),
      );
    });
    // 清单里 state=conflict（落后 1）。
    const list = await listSandboxes(h, p);
    const view = list.sandboxes.find((row2) => row2.id === sandbox.id);
    expect(view?.state).toBe("conflict");
    expect(view?.behind).toBe(1);
    // ---- 解完再合（A-53）：把 main 并进自己的分支（-X ours 当解冲突），落后归零，再合干净通过。 ----
    await git(
      [
        ...TEST_IDENTITY,
        "merge",
        "-X",
        "ours",
        "-m",
        "把默认分支并进来，解完冲突",
        "refs/heads/main",
      ],
      dir,
    );
    const resolved = await listSandboxes(h, p);
    expect(resolved.sandboxes.find((row2) => row2.id === sandbox.id)?.state).toBe("resolved");
    const second = await mergeSandbox(h, p, sandbox.id);
    expect(second.status).toBe(200);
    expect(sandboxOf(second).state).toBe("merged");
    expect(await bareMain(h, p.projectId)).not.toBe(headAfterMove);
  }, 60_000);

  it("派单失败（A-52 的另一面）：启动器拉不起来，409 的 message 说明没派成，事件 resolveDispatched 为假", async () => {
    const failApp = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      launcher: () => {
        throw new Error("桩：拉起当场失败");
      },
      git: { git: mutable.runner },
    });
    try {
      const { projectFor } = await import("./testing/sessions.ts");
      const { cookie, projectId } = await projectFor(database.db, failApp, "sbx-dispatch-x");
      const failHarness: Harness = createHarness(database.db, failApp, h.root);
      const p = { cookie, projectId, slug: "dispatch" };
      const res = await createSandbox(failHarness, p, "no-dispatch");
      expect(res.status).toBe(201); // 拉不起来不影响建。
      const sandbox = sandboxOf(res);
      const dir = sandboxDirOf(failHarness, projectId, "no-dispatch");
      await writeFile(join(dir, "README.md"), "# 沙盒标题\n", "utf8");
      await commitIn(dir, "改标题（沙盒）");
      await moveMainOnLine(failHarness, p, "主干标题");
      const reply = await mergeSandbox(failHarness, p, sandbox.id);
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("sessions_sandbox_conflict");
      expect(reply.error?.message).toContain("没有派成");
      expect(reply.error?.details?.commits).toBe(1);
      // 轨迹里那条指令还是落了（A-52：派没派成都留着），但事件说没派成。
      const transcript = await failApp.app.request(
        `${SESSIONS.transcript(projectId, sandbox.sessionId)}?limit=50`,
        { headers: { cookie, host: "127.0.0.1:4261" } },
      );
      const entries = (
        (await transcript.json()) as {
          entries: Array<{ kind: string; text: string; senderId: string | null }>;
        }
      ).entries;
      expect(
        entries.some(
          (row) => row.kind === "user" && row.senderId === null && row.text.includes("不推送"),
        ),
      ).toBe(true);
      const events = await sessionsEvents(database.db, "sessions.sandbox.conflicted");
      const conflicted = events.find((row) => row.subject === sandbox.id);
      expect(((conflicted?.payload ?? {}) as Record<string, unknown>).resolveDispatched).toBe(
        false,
      );
    } finally {
      await failApp.sessions.service.shutdown();
    }
  }, 60_000);
});

/** 给另一个应用包一个 harness（同样的库和根目录，supervisor 各是各的）。 */
function busyHarness(busyApp: Awaited<ReturnType<typeof stageSessions>>): Harness {
  return createHarness(database.db, busyApp, h.root);
}
