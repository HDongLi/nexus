import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bareMain,
  branchThere,
  commitIn,
  createHarness,
  createSandbox,
  discardSandbox,
  dirThere,
  rmWorktree,
  stopSession,
  failingForSandboxGit,
  git,
  listSandboxes,
  mergeSandbox,
  mutableGit,
  newProject,
  sandboxDirOf,
  sandboxOf,
  until,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { FAKE_ASSISTANT, SESSIONS, sessionsEvents, stageSessions } from "./testing/sessions.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 沙盒的建与清单（规格 A-44…A-48）：配额前置查、幂等与续挂、状态现算、unknown 隔离、git 预算、
 * 清残对账。合入协议在 sessions-sandbox-merge*.integration.test.ts，废弃在 sessions-sandbox-discard。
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
    sandboxQuota: 2,
    git: { git: mutable.runner },
  });
  h = createHarness(database.db, app, root);
}, 30_000);

afterAll(async () => {
  await app.sessions.service.shutdown();
  await roots.removeAll();
  await database.close();
});

/** 每个用例一个新工程：配额、任务名互不沾染（在役不重名的索引按工程分）。 */
async function project(): Promise<Project> {
  return newProject(h);
}

describe("建沙盒（A-44…A-46）", () => {
  it("201：工作树在、分支指向默认分支当时的提交、默认分支一字未动、会话跟着拉起", async () => {
    const p = await project();
    const head = await bareMain(h, p.projectId);
    const reply = await createSandbox(h, p, "fix-login");
    expect(reply.status).toBe(201);
    const sandbox = sandboxOf(reply);
    // Sandbox 恰好十五个键。
    expect(Object.keys(sandbox).sort()).toEqual(
      [
        "id",
        "projectId",
        "task",
        "branch",
        "sessionId",
        "state",
        "ahead",
        "behind",
        "dirty",
        "baseCommit",
        "mergeCommit",
        "createdById",
        "createdAt",
        "mergedAt",
        "lastConflictAt",
        "sourceSessionId",
      ].sort(),
    );
    expect(sandbox.task).toBe("fix-login");
    expect(sandbox.branch).toBe("nexus-task/fix-login");
    expect(sandbox.baseCommit).toBe(head);
    expect(sandbox.state).toBe("idle");
    expect(sandbox.ahead).toBe(0);
    expect(sandbox.behind).toBe(0);
    expect(sandbox.dirty).toBe(false);
    expect(sandbox.mergeCommit).toBeNull();
    // 工作树在，分支指向 main 当时的提交，main 没动。
    expect(await dirThere(sandboxDirOf(h, p.projectId, "fix-login"))).toBe(true);
    const branchHead = await git(
      ["rev-parse", "refs/heads/nexus-task/fix-login"],
      join(h.root, `${p.projectId}.git`),
    );
    expect(branchHead.trim()).toBe(head);
    expect(await bareMain(h, p.projectId)).toBe(head);
    // 会话跟着建出来并拉起（kind=sandbox，名字=任务名，指回沙盒）。
    const sessions = await app.app.request(SESSIONS.sessionsOf(p.projectId), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    const list = (await sessions.json()) as {
      sessions: Array<{
        id: string;
        kind: string;
        name: string;
        sandboxId: string;
        status: string;
      }>;
    };
    const sandboxSession = list.sessions.find((row) => row.kind === "sandbox");
    expect(sandboxSession?.name).toBe("fix-login");
    expect(sandboxSession?.sandboxId).toBe(sandbox.id);
    expect(sandboxSession?.id).toBe(sandbox.sessionId);
    await until(database.db, "沙盒会话 running", async () => {
      const fresh = await app.app.request(SESSIONS.session(p.projectId, sandbox.sessionId), {
        headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
      });
      return ((await fresh.json()) as { session: { status: string } }).session.status === "running";
    });
    // 事件：sandbox.created，键集合照设计表，带请求号。
    const events = await sessionsEvents(database.db, "sessions.sandbox.created");
    const created = events.find((row) => row.subject === sandbox.id);
    expect(created?.source).toBe("sessions");
    expect(Object.keys(created?.payload ?? {}).sort()).toEqual(
      ["actorId", "baseCommit", "branch", "projectId", "sandboxId", "task"].sort(),
    );
    expect(created?.trace_id).not.toBeNull();
  }, 30_000);

  it("形状：任务名不合规则 400；多一个 cwd 也 400；助手编号不认得 400", async () => {
    const p = await project();
    expect((await createSandbox(h, p, "")).status).toBe(400);
    expect((await createSandbox(h, p, "x".repeat(41))).status).toBe(400);
    expect((await createSandbox(h, p, "有中文")).status).toBe(400);
    expect((await createSandbox(h, p, "a.b")).status).toBe(400);
    const extra = await createSandbox(h, p, "ok-name", { cwd: "/tmp" });
    expect(extra.status).toBe(400);
    expect(extra.error?.code).toBe("invalid_request");
    const unknown = await createSandbox(h, p, "ok-name-2", { assistant: "no-such" });
    expect(unknown.status).toBe(400);
  }, 30_000);

  it("助手不可用 409：git 都不跑，盘上没有目录也没有分支", async () => {
    const p = await project();
    const head = await bareMain(h, p.projectId);
    const reply = await createSandbox(h, p, "ghost", { assistant: "missing" });
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("sessions_assistant_unavailable");
    expect(await dirThere(sandboxDirOf(h, p.projectId, "ghost"))).toBe(false);
    expect(await branchThere(h, p.projectId, "nexus-task/ghost")).toBe(false);
    expect(await bareMain(h, p.projectId)).toBe(head);
  }, 30_000);

  it("配额（A-45）：建到第三个 409；废弃一个再建 201；清单回显配额", async () => {
    const p = await project();
    const a = sandboxOf(await createSandbox(h, p, "task-a"));
    expect((await createSandbox(h, p, "task-b")).status).toBe(201);
    const third = await createSandbox(h, p, "task-c");
    expect(third.status).toBe(409);
    expect(third.error?.code).toBe("sessions_quota_exceeded");
    expect((await discardSandbox(h, p, a.id)).status).toBe(200);
    expect((await createSandbox(h, p, "task-c")).status).toBe(201);
    const list = await listSandboxes(h, p);
    expect(list.quota).toBe(2);
    expect(list.sandboxes.map((row) => row.task).sort()).toEqual(["task-b", "task-c"]);
    // 废弃的不在清单里（A-47：回没废弃的）。
    expect(list.sandboxes.some((row) => row.id === a.id)).toBe(false);
  }, 30_000);

  it("幂等与续挂（A-46）：同名再建回 200 已有的；目录不在就挂回去、提交都还在", async () => {
    const p = await project();
    const first = sandboxOf(await createSandbox(h, p, "same-task"));
    const again = await createSandbox(h, p, "same-task");
    expect(again.status).toBe(200);
    expect(sandboxOf(again).id).toBe(first.id);
    // 目录被手工删掉（残登记还在）：再建挂回去，提交都还在。
    const dir = sandboxDirOf(h, p.projectId, "same-task");
    await commitIn(dir, "续挂前的一笔");
    await stopSession(h, p, first.sessionId);
    await rmWorktree(dir);
    const revived = await createSandbox(h, p, "same-task");
    expect(revived.status).toBe(200);
    expect(await dirThere(dir)).toBe(true);
    const stdout = await git(
      ["rev-list", "--count", "refs/heads/main..refs/heads/nexus-task/same-task"],
      join(h.root, `${p.projectId}.git`),
    );
    expect(Number(stdout.trim())).toBe(1);
  }, 30_000);

  it("已合入未废弃的沙盒还占着名字（A-46 的 409）：废弃之后名字可以再用（A-57）", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "occupied"));
    await commitIn(sandboxDirOf(h, p.projectId, "occupied"), "占名前的一笔");
    expect((await mergeSandbox(h, p, sandbox.id)).status).toBe(200);
    const taken = await createSandbox(h, p, "occupied");
    expect(taken.status).toBe(409);
    expect(taken.error?.code).toBe("sessions_name_taken");
    expect((await discardSandbox(h, p, sandbox.id, { force: true })).status).toBe(200);
    expect((await createSandbox(h, p, "occupied")).status).toBe(201);
  }, 30_000);
});

describe("清单与状态现算（A-47、A-48）", () => {
  it("git 预算：三个沙盒的清单至多 13 条命令；能直接造的状态各就各位", async () => {
    // 共享应用的配额是 2（给配额测试用）；这条要三个在役，自己装一个配额 3 的。
    const roomy = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      git: { git: mutable.runner },
    });
    const budgetHarness = createHarness(database.db, roomy, h.root);
    const p = await newProject(budgetHarness);
    const idle = sandboxOf(await createSandbox(budgetHarness, p, "st-idle"));
    const ready = sandboxOf(await createSandbox(budgetHarness, p, "st-ready"));
    const dirty = sandboxOf(await createSandbox(budgetHarness, p, "st-dirty"));
    await commitIn(sandboxDirOf(h, p.projectId, "st-ready"), "领先一笔");
    await writeFile(
      join(sandboxDirOf(h, p.projectId, "st-dirty"), "scratch.txt"),
      "半截活",
      "utf8",
    );

    let counted = 0;
    mutable.set({
      async run(args, cwd) {
        counted += 1;
        return createGitRunner().run(args, cwd);
      },
    });
    try {
      const list = await listSandboxes(budgetHarness, p);
      const stateOf = (id: string) => list.sandboxes.find((row) => row.id === id)?.state;
      expect(stateOf(idle.id)).toBe("idle");
      expect(stateOf(ready.id)).toBe("ready");
      expect(stateOf(dirty.id)).toBe("dirty");
      const readyView = list.sandboxes.find((row) => row.id === ready.id);
      expect(readyView?.ahead).toBe(1);
      expect(readyView?.behind).toBe(0);
      const dirtyView = list.sandboxes.find((row) => row.id === dirty.id);
      expect(dirtyView?.dirty).toBe(true);
      // A-47 的预算：每沙盒至多 4 条 + 工作树清单一次。实现是 3 条一个沙盒、不跑工作树清单，只会更少。
      expect(counted).toBeLessThanOrEqual(13);
    } finally {
      mutable.set(createGitRunner());
      await roomy.sessions.service.shutdown();
    }
  }, 30_000);

  it("unknown 隔离（A-47）：一个沙盒的 git 坏了只它自己 unknown、字段留空，别的不受影响", async () => {
    const p = await project();
    const good = sandboxOf(await createSandbox(h, p, "iso-good"));
    const bad = sandboxOf(await createSandbox(h, p, "iso-bad"));
    await commitIn(sandboxDirOf(h, p.projectId, "iso-good"), "好沙盒的一笔");
    const isolated = await stageSessions(database.db, h.root, {
      sandboxQuota: 4,
      assistants: [{ id: "fake", name: "假助手", command: [process.execPath, FAKE_ASSISTANT] }],
      git: {
        git: failingForSandboxGit(
          "nexus-task/iso-bad",
          sandboxDirOf(h, p.projectId, "iso-bad"),
          createGitRunner(),
        ),
      },
    });
    try {
      const res = await isolated.app.request(SESSIONS.sandboxesOf(p.projectId), {
        headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        sandboxes: Array<{
          id: string;
          state: string;
          ahead: number | null;
          behind: number | null;
        }>;
      };
      const badView = body.sandboxes.find((row) => row.id === bad.id);
      const goodView = body.sandboxes.find((row) => row.id === good.id);
      expect(badView?.state).toBe("unknown");
      expect(badView?.ahead).toBeNull();
      expect(badView?.behind).toBeNull();
      expect(goodView?.state).toBe("ready");
      expect(goodView?.ahead).toBe(1);
    } finally {
      await isolated.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("总览计数（A-08 的沙盒两数，库内近似口径）", () => {
  it("在役数与冲突记录数", async () => {
    const p = await project();
    await createSandbox(h, p, "ov-one");
    const two = sandboxOf(await createSandbox(h, p, "ov-two"));
    await database.db.execute(
      sql`update sandboxes set last_conflict_at = now() where id = ${two.id}`,
    );
    const res = await app.app.request(SESSIONS.overview, {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    const body = (await res.json()) as {
      projects: Array<{ projectId: string; activeSandboxes: number; conflictSandboxes: number }>;
    };
    const mine = body.projects.find((row) => row.projectId === p.projectId);
    expect(mine?.activeSandboxes).toBe(2);
    expect(mine?.conflictSandboxes).toBe(1);
  }, 30_000);
});

describe("清残对账（A-59）", () => {
  it("手工删目录 → 清单 missing → 重建模块 prune → 废弃后名字再用", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "reconciled"));
    const dir = sandboxDirOf(h, p.projectId, "reconciled");
    await commitIn(dir, "一笔");
    await stopSession(h, p, sandbox.sessionId);
    await rmWorktree(dir);
    // 手工删掉目录（登记还在）：清单按 A-48 第一判就是 missing（目录不在，不用跑 git）。
    const pre = await listSandboxes(h, p);
    expect(pre.sandboxes.find((row) => row.id === sandbox.id)?.state).toBe("missing");
    // 重建模块跑对账：worktree prune 清残登记。
    const rebooted = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      git: { git: mutable.runner },
    });
    try {
      const res = await rebooted.app.request(SESSIONS.sandboxesOf(p.projectId), {
        headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
      });
      const body = (await res.json()) as { sandboxes: Array<{ id: string; state: string }> };
      expect(body.sandboxes.find((row) => row.id === sandbox.id)?.state).toBe("missing");
      // git 的工作树清单里没有它了。
      const worktrees = await git(
        ["worktree", "list", "--porcelain"],
        join(h.root, `${p.projectId}.git`),
      );
      expect(worktrees).not.toContain("reconciled");
      // 废弃它（force：有一笔未合入提交）之后名字可以再用。
      const dres = await rebooted.app.request(SESSIONS.sandboxDiscard(p.projectId, sandbox.id), {
        method: "POST",
        headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      expect(dres.status).toBe(200);
    } finally {
      await rebooted.sessions.service.shutdown();
    }
    expect((await createSandbox(h, p, "reconciled")).status).toBe(201);
  }, 60_000);

  it(".merge 下的残留临时树端掉；空的项目目录删掉", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "leftover"));
    await stopSession(h, p, sandbox.sessionId);
    await rmWorktree(sandboxDirOf(h, p.projectId, "leftover"));
    const { mkdir, writeFile: wf } = await import("node:fs/promises");
    await mkdir(join(h.root, ".merge", "junk-leftover"), { recursive: true });
    await wf(join(h.root, ".merge", "junk-leftover", "x.txt"), "残", "utf8");
    const rebooted = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      git: { git: mutable.runner },
    });
    try {
      expect(await dirThere(join(h.root, ".merge", "junk-leftover"))).toBe(false);
      // 废弃这个 missing 的沙盒之后，.sandboxes/<工程>/ 空了；再对账一次，空目录也删掉。
      const dres = await rebooted.app.request(SESSIONS.sandboxDiscard(p.projectId, sandbox.id), {
        method: "POST",
        headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      expect(dres.status).toBe(200);
    } finally {
      await rebooted.sessions.service.shutdown();
    }
    const onceMore = await stageSessions(database.db, h.root, {
      sandboxQuota: 3,
      git: { git: mutable.runner },
    });
    await onceMore.sessions.service.shutdown();
    expect(await dirThere(join(h.root, ".sandboxes", p.projectId))).toBe(false);
  }, 60_000);
});
