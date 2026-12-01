import type { DatabaseHandle } from "@nexus/db";
import { createGitRunner } from "@nexus/projects";
import { createSpawnLauncher, type ProcessLauncher } from "@nexus/sessions";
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
  discardSandbox,
  listSandboxes,
  mutableGit,
  newProject,
  rawSandboxRow,
  sandboxDirOf,
  sandboxOf,
  until,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { rawSession, sessionsEvents, stageSessions } from "./testing/sessions.ts";

/**
 * 被强制闸拦下的废弃不留副作用（2026-11-30，第 5 片审查 D-05，T-0042）：废弃先判闸、再强杀、杀完再数一遍。
 * 审查的现场：在跑的任务，沙盒工作树里有一个没提交的文件，人没点强制点了废弃——行内提示「被拦下」，
 * 可代理已经被杀，下一拍任务转等人。这里从启动器那侧（退出回调触发没触发）和库里（快照的会话状态）
 * 两头钉住「被拦下的请求什么都没动」；再钉强制那一路和「强杀前干净、强杀后变脏」那一景。
 * 强制闸本身（A-58）、强杀、幂等、同事务回滚在 sessions-sandbox-discard.integration.test.ts。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let app: Awaited<ReturnType<typeof stageSessions>>;
let mutable: ReturnType<typeof mutableGit>;
let h: Harness;
/** 每次进程退出记一笔：哪个会话、退出码（「进程没死」从启动器这侧看）。 */
const exits: Array<{ sessionId: string; code: number | null }> = [];

/** 真拉起，但每次进程退出都记一笔。 */
function exitRecordingLauncher(inner: ProcessLauncher = createSpawnLauncher()): ProcessLauncher {
  return (options) => {
    const proc = inner(options);
    return {
      pid: proc.pid,
      stdout: proc.stdout,
      stderr: proc.stderr,
      writeLine(line) {
        proc.writeLine(line);
      },
      onExit(callback) {
        proc.onExit((code) => {
          exits.push({ sessionId: options.env.NEXUS_SESSION_ID ?? "", code });
          callback(code);
        });
      },
      requestExit() {
        proc.requestExit();
      },
      forceKill() {
        return proc.forceKill();
      },
    };
  };
}

/** 一个会话的进程退出过几回。 */
function exitsOf(sessionId: string): number {
  return exits.filter((exit) => exit.sessionId === sessionId).length;
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const root = await roots.fresh();
  mutable = mutableGit();
  app = await stageSessions(database.db, root, {
    sandboxQuota: 3,
    launcher: exitRecordingLauncher(),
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
  return newProject(h, "gate");
}

/** 等沙盒会话 running（代理报了就绪）。 */
async function waitRunning(sandboxId: string): Promise<void> {
  await until(database.db, "沙盒会话 running", async () => {
    return (await app.sessions.service.sandboxSnapshot(sandboxId))?.session?.status === "running";
  });
}

/** 等一个会话的进程死透：退出回调触发过、凭据删了行（收尾的最后一步，比行的状态硬）。 */
async function waitDead(sessionId: string): Promise<void> {
  await until(database.db, "代理进程死透", async () => {
    return exitsOf(sessionId) === 1 && (await credentialCount(database.db, sessionId)) === 0;
  });
}

async function sessionStatus(sandboxId: string): Promise<string | undefined> {
  return (await app.sessions.service.sandboxSnapshot(sandboxId))?.session?.status;
}

/** 某一种事件里 subject 是这个会话（或沙盒）的，按写入次序。 */
async function eventsOn(type: string, subject: string) {
  return (await sessionsEvents(database.db, type)).filter((row) => row.subject === subject);
}

/** 「沙盒上有东西」的两种形状（A-58 的两个信号）：没提交的改动、没合入的提交。 */
const SOMETHING_TO_KEEP = [
  {
    what: "工作树里有没提交的文件",
    task: "refused-dirty",
    put: (dir: string): Promise<void> => writeFile(join(dir, "wip.txt"), "半截", "utf8"),
    details: { commits: 0, dirty: true },
    state: "dirty",
  },
  {
    what: "分支上有没合入的提交",
    task: "refused-commit",
    put: (dir: string): Promise<void> => commitIn(dir, "没合入的一笔"),
    details: { commits: 1, dirty: false },
    state: "ready",
  },
] as const;

describe("被强制闸拦下的废弃不留副作用（审查 D-05）", () => {
  it.each(SOMETHING_TO_KEEP)(
    "在跑的沙盒会话、$what、不带强制点废弃：回 unmerged，会话还在役、进程没死",
    async ({ task, put, details, state }) => {
      const p = await project();
      const sandbox = sandboxOf(await createSandbox(h, p, task));
      const dir = sandboxDirOf(h, p.projectId, task);
      await waitRunning(sandbox.id);
      await put(dir);
      const head = await bareMain(h, p.projectId);

      const refused = await discardSandbox(h, p, sandbox.id);

      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.error?.code).toBe("sessions_sandbox_unmerged");
      expect(refused.error?.details).toEqual(details);
      // 被拦下的请求不留副作用：启动器的退出回调没触发，快照里会话是 running。
      expect(
        { exits: exitsOf(sandbox.sessionId), status: await sessionStatus(sandbox.id) },
        "被拦下的废弃不许杀代理：进程没死、会话还在役",
      ).toEqual({ exits: 0, status: "running" });
      // 凭据还在（收尾会删它的行），会话没有 stopped 事件；沙盒、树、分支、默认分支、记录、废弃事件都没动。
      expect(await credentialCount(database.db, sandbox.sessionId)).toBe(1);
      expect(await eventsOn("sessions.session.stopped", sandbox.sessionId)).toEqual([]);
      // 被拦下的废弃不连带收起会话（2026-12-01 T-0065，A-77：收起只跟着成功的废弃走）：它还在清单里。
      expect((await rawSession(database.db, sandbox.sessionId))?.archived_at).toBeNull();
      expect(await eventsOn("sessions.session.archived", sandbox.sessionId)).toEqual([]);
      expect(await listSandboxes(h, p)).toMatchObject({
        sandboxes: [{ id: sandbox.id, state }],
      });
      expect(await dirThere(dir)).toBe(true);
      expect(await branchThere(h, p.projectId, `nexus-task/${task}`)).toBe(true);
      expect(await bareMain(h, p.projectId)).toBe(head);
      expect((await rawSandboxRow(database.db, sandbox.id))?.discarded_at).toBeNull();
      expect(await eventsOn("sessions.sandbox.discarded", sandbox.id)).toEqual([]);
    },
    60_000,
  );

  it("带了强制才杀、才摘：会话收掉、凭据作废，树和分支删掉，事件记强制", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "forced"));
    const dir = sandboxDirOf(h, p.projectId, "forced");
    await waitRunning(sandbox.id);
    await writeFile(join(dir, "wip.txt"), "半截", "utf8");

    const forced = await discardSandbox(h, p, sandbox.id, { force: true });

    expect(forced.status, JSON.stringify(forced.body)).toBe(200);
    await waitDead(sandbox.sessionId);
    expect(await sessionStatus(sandbox.id)).toBe("stopped");
    expect(await dirThere(dir)).toBe(false);
    expect(await branchThere(h, p.projectId, "nexus-task/forced")).toBe(false);
    const [event] = await eventsOn("sessions.sandbox.discarded", sandbox.id);
    expect(event?.payload).toMatchObject({ unmergedCommits: 0, forced: true });
    // 废弃成了，它的会话连带收起（A-57 勘误、A-77）：一条收起事件，操作者是点废弃的人。
    const [archived] = await eventsOn("sessions.session.archived", sandbox.sessionId);
    expect(archived?.payload).toMatchObject({
      sessionId: sandbox.sessionId,
      projectId: p.projectId,
      kind: "sandbox",
      name: "forced",
      actorId: (await rawSession(database.db, sandbox.sessionId))?.created_by_id,
    });
    expect((await rawSession(database.db, sandbox.sessionId))?.archived_at).not.toBeNull();
  }, 60_000);

  it("强杀前干净、强杀后变脏、没点强制：会话已经停了，树和分支都留着，回 unmerged", async () => {
    const p = await project();
    const sandbox = sandboxOf(await createSandbox(h, p, "race"));
    const dir = sandboxDirOf(h, p.projectId, "race");
    await waitRunning(sandbox.id);
    const real = createGitRunner();
    // 桩：这个工作树的 status --porcelain 第一回（强杀前那一遍清点）照常回干净，第二回（强杀后那一遍）
    // 回「有改动」——代理恰好在两遍之间落了一个文件。别的 git 照常跑。
    let statusCalls = 0;
    mutable.set({
      async run(args, cwd) {
        if (args[0] === "status" && cwd === dir) {
          statusCalls += 1;
          if (statusCalls === 2) return { stdout: "?? late.txt\n", stderr: "" };
        }
        return real.run(args, cwd);
      },
    });
    try {
      const refused = await discardSandbox(h, p, sandbox.id);

      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.error?.details).toEqual({ commits: 0, dirty: true });
      expect(statusCalls, "清点跑了两遍：强杀前、强杀后").toBe(2);
      // 强杀是真的发生了；东西都在：不摘树、不删分支、记录没标废弃、没发废弃事件。
      await waitDead(sandbox.sessionId);
      expect(await sessionStatus(sandbox.id)).toBe("stopped");
      expect(await dirThere(dir)).toBe(true);
      expect(await branchThere(h, p.projectId, "nexus-task/race")).toBe(true);
      expect((await rawSandboxRow(database.db, sandbox.id))?.discarded_at).toBeNull();
      expect(await eventsOn("sessions.sandbox.discarded", sandbox.id)).toEqual([]);
      // 沙盒没废弃成，会话也不收起：还在清单里，人看一眼再决定要不要强制（2026-12-01 T-0065）。
      expect((await rawSession(database.db, sandbox.sessionId))?.archived_at).toBeNull();
      expect(await eventsOn("sessions.session.archived", sandbox.sessionId)).toEqual([]);
    } finally {
      mutable.set(real);
    }
  }, 60_000);
});
