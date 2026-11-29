import type { QueueSessions } from "@nexus/queue";
import { createGitRunner } from "@nexus/projects";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeSandboxes,
  dispatchTask,
  sandboxDir,
  sandboxList,
  untilThat,
  viewOf,
  waitReceipts,
  waitTaskRunning,
} from "./testing/queue-dispatch.ts";
import { dirtyFile, failingGitWhen, isRemoveCall } from "./testing/queue-git.ts";
import {
  enqueue,
  enqueuedId,
  eventsOfSubject,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStageOptions,
} from "./testing/queue-stage.ts";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import {
  sandboxRowOf,
  startReceiptBridge,
  taskAssistants,
  type ReceiptBridge,
} from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  createSandbox,
  credentialCount,
  mutableGit,
  newProject,
  sandboxOf,
} from "./testing/sandboxes.ts";
import { capturingLauncher, FAKE_ASSISTANT, rawSession, SESSIONS } from "./testing/sessions.ts";
import { call } from "./testing/kit.ts";

/**
 * 工位回收（规格 Q-35 到 Q-38）：队列永不带强制、死工位的回收与四个对照组、会话在处理的不收。
 * 每一景自己一个库、一个仓库根、一台配额收紧的应用；git 的失败桩只挡「摘树」那一步。
 */

let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let captured: Array<NodeJS.ProcessEnv>;
let anyApp: TestApp["app"];
/** 队列每一回调废弃时给的 force：整个文件里不许出现 true（规格 Q-36）。 */
const forces: unknown[] = [];

/** 包一层：把队列调废弃时给的 force 抄下来（人经路由废弃的不经过它）。 */
const neverForce = (real: QueueSessions): QueueSessions => ({
  ...real,
  async discardSandbox(caller, projectId, sandboxId, input, traceId) {
    forces.push(input.force ?? null);
    return real.discardSandbox(caller, projectId, sandboxId, input, traceId);
  },
});

beforeAll(async () => {
  roots = projectRoots();
  captured = [];
  bridge = await startReceiptBridge(() => anyApp);
}, 30_000);

afterAll(async () => {
  await bridge.close();
  await roots.removeAll();
  expect(forces, "队列调废弃从来没有带过强制").not.toContain(true);
});

/** 一台配额收紧的现场：git 失败桩 armed 时摘树那一步失败，其余照常跑真 git。 */
async function tight(quota: number, extra: QueueStageOptions = {}) {
  const own = await createTestDatabase();
  const stub = { armed: false };
  const swaps = mutableGit();
  swaps.set(failingGitWhen(stub, isRemoveCall, createGitRunner()));
  const stage = await stageQueue(own.db, await roots.fresh(), {
    apiBase: bridge.base,
    sandboxQuota: quota,
    git: swaps.runner,
    wrapSessions: neverForce,
    sessions: { launcher: capturingLauncher(captured) },
    ...extra,
  });
  anyApp = stage.app.app;
  return {
    own,
    stage,
    stub,
    close: async (): Promise<void> => {
      await stage.stop();
      await own.close();
    },
  };
}

describe("队列不强弃（Q-36）", () => {
  it("工作树里放一个没提交的文件后让任务失败：队列的废弃调用不带强制，被拒，沙盒还在；人在会话页带强制废弃：它消失", async () => {
    const { own, stage, close } = await tight(2);
    try {
      const p = await newProject(stage.h, "q36");
      const run = await dispatchTask(stage, p, "半路留下草稿就失败了 FAKE_FAILED");
      await waitReceipts(stage, run.sessionId, 1);
      await dirtyFile(
        sandboxDir(stage, p.projectId, (await viewOf(stage, p, run.sandboxId)).task),
        "草稿.txt",
      );
      await stage.tick();
      expect(await statusOf(own.db, run.taskId)).toBe("failed");
      expect(forces.at(-1)).not.toBe(true);
      expect(
        (await sandboxRowOf(own.db, run.sandboxId))?.discarded_at,
        "被拒：沙盒还在",
      ).toBeNull();
      expect((await sandboxList(stage, p)).some((box) => box.id === run.sandboxId)).toBe(true);
      // 人点两下带强制的废弃（路由这边就是带 force）：它消失。
      const person = await call(
        stage.app.app,
        SESSIONS.sandboxDiscard(p.projectId, run.sandboxId),
        { method: "POST", cookie: p.cookie, body: { force: true } },
      );
      expect(person.status).toBe(200);
      expect((await sandboxList(stage, p)).some((box) => box.id === run.sandboxId)).toBe(false);
    } finally {
      await close();
    }
  }, 90_000);
});

describe("配额满时回收死工位（Q-37）", () => {
  it("配额设 2：两条任务收场时废弃被 git 的失败桩挡了一次，各留一个零提交、干净的沙盒占满配额；撤掉桩入第三条：下一拍两个死工位被回收，第三条派出", async () => {
    const { own, stage, stub, close } = await tight(2);
    try {
      const p = await newProject(stage.h, "q37");
      const first = await dispatchTask(stage, p, "第一件失败 FAKE_FAILED");
      await waitReceipts(stage, first.sessionId, 1);
      stub.armed = true;
      await stage.tick();
      const second = await dispatchTask(stage, p, "第二件失败 FAKE_FAILED");
      await waitReceipts(stage, second.sessionId, 1);
      await stage.tick();
      for (const run of [first, second]) {
        expect(await statusOf(own.db, run.taskId)).toBe("failed");
        // 待处置而没处置成的，就是死工位：会话已经收掉，沙盒零提交、干净，还占着位。
        expect((await taskRow(own.db, run.taskId))?.disposed_at).toBeNull();
        expect((await sandboxRowOf(own.db, run.sandboxId))?.discarded_at).toBeNull();
        expect((await rawSession(own.db, run.sessionId))?.status).toBe("stopped");
        expect(await viewOf(stage, p, run.sandboxId)).toMatchObject({ ahead: 0, dirty: false });
      }
      expect(await activeSandboxes(own.db, p.projectId)).toBe(2);
      stub.armed = false;
      const third = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: "第三件 FAKE_ASK" }),
      );
      await stage.fire();
      for (const run of [first, second]) {
        expect((await sandboxRowOf(own.db, run.sandboxId))?.discarded_at).not.toBeNull();
      }
      await waitTaskRunning(stage, third);
      expect(await statusOf(own.db, third), dumpWarnings(stage.app)).toBe("running");
      expect(await activeSandboxes(own.db, p.projectId)).toBe(1);
    } finally {
      await close();
    }
  }, 180_000);

  it("对照组一：人建的零提交、干净的沙盒，名字恰好以 task- 开头——配额满时不被碰，新任务留在排队", async () => {
    const { own, stage, close } = await tight(1);
    try {
      const p = await newProject(stage.h, "q37a");
      const lookalike = sandboxOf(await createSandbox(stage.h, p, "task-lookalike"));
      expect(await viewOf(stage, p, lookalike.id)).toMatchObject({
        ahead: 0,
        dirty: false,
        createdById: expect.any(String),
      });
      const taskId = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: "排不上的活" }),
      );
      await stage.fire();
      for (let i = 0; i < 2; i += 1) await stage.tick();
      const row = await taskRow(own.db, taskId);
      expect(row?.status).toBe("queued");
      expect(row?.reason).toContain("配额");
      expect(row?.reason).toContain("其中 0 个是队列自己的");
      expect((await sandboxRowOf(own.db, lookalike.id))?.discarded_at).toBeNull();
      expect(
        (await eventsOfSubject(own.db, lookalike.id)).some(
          (event) => event.type === "sessions.sandbox.discarded",
        ),
      ).toBe(false);
    } finally {
      await close();
    }
  }, 90_000);

  it("对照组二、三：等人任务的有提交沙盒、失败任务的有未提交改动的沙盒——都不被碰，新任务留在排队", async () => {
    const waiting = await tight(1);
    try {
      const p = await newProject(waiting.stage.h, "q37b");
      const run = await dispatchTask(
        waiting.stage,
        p,
        "要人裁决 FAKE_BLOCKED FAKE_COMMIT FAKE_ASK",
      );
      await waitReceipts(waiting.stage, run.sessionId, 1);
      await waiting.stage.tick();
      expect(await statusOf(waiting.own.db, run.taskId)).toBe("waiting");
      const taskId = enqueuedId(
        await enqueue(waiting.stage.app.app, p.cookie, p.projectId, { text: "等工位的活" }),
      );
      await waiting.stage.fire();
      await waiting.stage.tick();
      expect(await statusOf(waiting.own.db, taskId)).toBe("queued");
      expect((await taskRow(waiting.own.db, taskId))?.reason).toContain("其中 1 个是队列自己的");
      expect((await sandboxRowOf(waiting.own.db, run.sandboxId))?.discarded_at).toBeNull();
      expect((await viewOf(waiting.stage, p, run.sandboxId)).ahead).toBe(1);
    } finally {
      await waiting.close();
    }
    const dirty = await tight(1);
    try {
      const p = await newProject(dirty.stage.h, "q37c");
      const run = await dispatchTask(dirty.stage, p, "留下没提交的改动就失败了 FAKE_FAILED");
      await waitReceipts(dirty.stage, run.sessionId, 1);
      await dirtyFile(
        sandboxDir(dirty.stage, p.projectId, (await viewOf(dirty.stage, p, run.sandboxId)).task),
        "没提交.txt",
      );
      await dirty.stage.tick();
      expect(await statusOf(dirty.own.db, run.taskId)).toBe("failed");
      const taskId = enqueuedId(
        await enqueue(dirty.stage.app.app, p.cookie, p.projectId, { text: "也等工位的活" }),
      );
      await dirty.stage.fire();
      await dirty.stage.tick();
      expect(await statusOf(dirty.own.db, taskId)).toBe("queued");
      expect(
        (await sandboxRowOf(dirty.own.db, run.sandboxId))?.discarded_at,
        "有未提交改动：留给人在会话页处置",
      ).toBeNull();
    } finally {
      await dirty.close();
    }
  }, 180_000);

  it("对照组四：在跑任务的沙盒不被碰——配额因它而满时新任务一直留在排队，它的会话和进程照旧", async () => {
    const { own, stage, close } = await tight(1);
    try {
      const p = await newProject(stage.h, "q37d");
      const live = await dispatchTask(stage, p, "还在跑的活");
      const third = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: "等工位的活" }),
      );
      await stage.fire();
      for (let i = 0; i < 2; i += 1) await stage.tick();
      // 有在跑的任务时派发那一步根本不发生（Q-15），所以连「等工位」的原因都不写；沙盒上没有任何废弃的痕迹。
      const row = await taskRow(own.db, third);
      expect(row?.status).toBe("queued");
      expect(row?.reason).toBe("");
      expect(await statusOf(own.db, live.taskId)).toBe("running");
      expect((await sandboxRowOf(own.db, live.sandboxId))?.discarded_at).toBeNull();
      expect(
        (await eventsOfSubject(own.db, live.sandboxId)).some(
          (event) => event.type === "sessions.sandbox.discarded",
        ),
      ).toBe(false);
      expect((await rawSession(own.db, live.sessionId))?.status).toBe("running");
      expect(await credentialCount(own.db, live.sessionId), "代理进程还在").toBe(1);
    } finally {
      await close();
    }
  }, 90_000);
});

describe("回收走会话模块的废弃（Q-38）", () => {
  it("死工位的会话报开始处理：这一拍不收，任务留在排队；它报结束处理后的下一拍才收；回收后进程不在了", async () => {
    const { own, stage, stub, close } = await tight(1, {
      assistants: [
        ...taskAssistants(),
        {
          id: "long",
          name: "长回合助手",
          command: [process.execPath, FAKE_ASSISTANT],
          env: { FAKE_MODE: "long_turn" },
        },
      ],
    });
    try {
      const p = await newProject(stage.h, "q38");
      const dead = await dispatchTask(stage, p, "留下死工位 FAKE_FAILED");
      await waitReceipts(stage, dead.sessionId, 1);
      stub.armed = true;
      await stage.tick();
      stub.armed = false;
      // 人在会话页把这个沙盒的会话换成长回合的助手重新启动，发一句话：它报开始处理。
      const started = await call(stage.app.app, SESSIONS.start(p.projectId, dead.sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { assistant: "long" },
      });
      expect(started.status).toBe(200);
      const said = await call(stage.app.app, SESSIONS.messages(p.projectId, dead.sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { text: "慢慢想" },
      });
      expect(said.status).toBe(201);
      await untilThat("会话报开始处理", async () => {
        return (
          (await stage.app.sessions.service.sandboxSnapshot(dead.sandboxId))?.session?.working ===
          true
        );
      });
      const taskId = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: "等这个工位的活" }),
      );
      await stage.fire();
      expect(await statusOf(own.db, taskId), "会话在处理：这一拍不收").toBe("queued");
      expect((await sandboxRowOf(own.db, dead.sandboxId))?.discarded_at).toBeNull();
      // 它报结束处理（人打断这一轮）之后的下一拍才收。
      const cut = await call(stage.app.app, SESSIONS.interrupt(p.projectId, dead.sessionId), {
        method: "POST",
        cookie: p.cookie,
      });
      expect(cut.status).toBe(200);
      await untilThat("收掉死工位、派出新任务", async () => {
        await stage.tick();
        return (await statusOf(own.db, taskId)) === "running";
      });
      expect((await sandboxRowOf(own.db, dead.sandboxId))?.discarded_at).not.toBeNull();
      expect(await rawSession(own.db, dead.sessionId)).toMatchObject({ status: "stopped" });
      expect(await credentialCount(own.db, dead.sessionId), "回收后进程不在了").toBe(0);
    } finally {
      await close();
    }
  }, 180_000);
});
