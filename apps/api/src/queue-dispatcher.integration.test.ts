import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  countingRepo,
  dispatchTask,
  untilThat,
  waitReceipts,
  waitTaskRunning,
} from "./testing/queue-dispatch.ts";
import { hangingGit } from "./testing/queue-git.ts";
import {
  enqueue,
  enqueuedId,
  queueEvents,
  FAST_READY,
  stageQueue,
  statusOf,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { boot, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { startReceiptBridge, taskAssistants, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { createHarness, newProject } from "./testing/sandboxes.ts";
import { capturingLauncher } from "./testing/sessions.ts";

/**
 * 派发器的拍（规格 Q-22、Q-34、Q-49）：不叠拍、收尾的时限、一拍里的异常隔离。
 * 拍由用例决定（假定时器）；只有「让定时器真的醒」那一景用真定时器。
 * 定时器四条、关停、启动对账在 queue-lifecycle.integration.test.ts。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
let captured: Array<NodeJS.ProcessEnv>;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  captured = [];
  stage = await stageQueue(database.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher(captured) },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

describe("不叠拍（Q-22）", () => {
  it("一拍卡在挂起的桩上，期间叫醒两次：没有另起一拍；桩放开后总共只多跑一拍", async () => {
    const hang = hangingGit(
      (args) => args[0] === "worktree" && args[1] === "add" && args[2] === "-b",
    );
    const counter = countingRepo();
    const stuck = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      git: hang.runner,
      repo: counter.repo,
    });
    try {
      const p = await newProject(stuck.h, "q22");
      const taskId = enqueuedId(
        await enqueue(stuck.app.app, p.cookie, p.projectId, { text: "会卡在建沙盒这一步的活" }),
      );
      const before = counter.ticks();
      // 叫醒的那一拍放出去：它卡在 git 桩上。
      expect(stuck.timers.fire()).toBe(1);
      await hang.waitHanging();
      expect(stuck.app.queue.dispatcher.state()).toMatchObject({ running: true, scheduled: false });
      stuck.app.queue.dispatcher.wake();
      stuck.app.queue.dispatcher.wake();
      expect(stuck.app.queue.dispatcher.state()).toMatchObject({
        running: true,
        wakePending: true,
        scheduled: false,
      });
      expect(stuck.timers.pendingCount(), "在跑时叫醒不另起定时器").toBe(0);
      hang.release();
      await stuck.app.queue.dispatcher.whenIdle();
      expect(counter.ticks(), "卡住的那一拍加补的一拍，只多跑一拍").toBe(before + 2);
      expect(stuck.app.queue.dispatcher.state().wakePending).toBe(false);
      // 派发跨拍：那两拍里助手没就绪的话任务还在排队，等到在跑再断言（数拍的两个断言在上面，先断言再等）。
      expect((await waitTaskRunning(stuck, taskId)).status).toBe("running");
    } finally {
      hang.release();
      await stuck.stop();
    }
  }, 120_000);
});

describe("收尾的时限（Q-34）", () => {
  it("回执落库后拨 10 秒：定时器自己醒的那一拍把活合了", async () => {
    const p = await newProject(stage.h, "q34a");
    const run = await dispatchTask(stage, p, "做完的活 FAKE_COMMIT FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    expect(await statusOf(db(), run.taskId)).toBe("running");
    expect(stage.timers.pendingCount(), "下一拍的定时器挂着").toBe(1);
    stage.clock.tick(10_000);
    expect(stage.timers.fire()).toBe(1);
    await stage.app.queue.dispatcher.whenIdle();
    expect(await statusOf(db(), run.taskId), dumpWarnings(stage.app)).toBe("done");
  }, 90_000);

  it("让定时器真的醒：入队到任务在跑不超过 10 秒", async () => {
    const real = await boot({
      db: database.db,
      projectsRoot: stage.h.root,
      dataDir: stage.h.root,
      assistants: taskAssistants(),
      apiBase: bridge.base,
      queue: { tuning: FAST_READY },
    });
    try {
      const p = await newProject(createHarness(database.db, real, stage.h.root), "q34b");
      const startedAt = performance.now();
      const taskId = enqueuedId(
        await enqueue(real.app, p.cookie, p.projectId, { text: "真的定时器 FAKE_ASK" }),
      );
      await untilThat("任务在跑", async () => (await statusOf(database.db, taskId)) === "running");
      const elapsed = performance.now() - startedAt;
      console.log(`真定时器：入队到在跑 ${String(Math.round(elapsed))} 毫秒`);
      expect(elapsed, `入队到在跑用了 ${String(Math.round(elapsed))} 毫秒`).toBeLessThan(10_000);
    } finally {
      await real.queue.service.shutdown();
      await real.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("一拍的异常（Q-49）", () => {
  it("两个工程各有在跑的任务，其中一个的仓储读取抛错：另一个照常收尾；日志里有带任务编号和这一拍标识的错误行；下一拍它恢复后照常收尾", async () => {
    const state = { throwsFor: "" };
    const picky = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      wrapSessions: (real) => ({
        ...real,
        async sessionReceipts(sessionId: string, after: number, limit: number) {
          if (sessionId === state.throwsFor) throw new Error("桩：这一条的回执读不出来");
          return real.sessionReceipts(sessionId, after, limit);
        },
      }),
    });
    try {
      const pa = await newProject(picky.h, "q49a");
      const pb = await newProject(picky.h, "q49b");
      const a = await dispatchTask(picky, pa, "甲工程的活 FAKE_COMMIT FAKE_ASK");
      // 甲的回执一到就让它读不出来（派乙的那一拍也会顺手收尾甲，所以先设下再派乙）。
      state.throwsFor = a.sessionId;
      const b = await dispatchTask(picky, pb, "乙工程的活 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(picky, a.sessionId, 1);
      await waitReceipts(picky, b.sessionId, 1);
      await picky.tick();
      expect(await statusOf(database.db, b.taskId), dumpWarnings(picky.app)).toBe("done");
      expect(await statusOf(database.db, a.taskId)).toBe("running");
      const line = picky.app.log
        .entries()
        .find((entry) => entry.level === 50 && entry.taskId === a.taskId);
      expect(line, dumpWarnings(picky.app)).toBeDefined();
      expect(line?.step).toBe("settle");
      expect(String(line?.tickId)).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(line?.err)).toContain("读不出来");
      expect(await queueEvents(database.db, "queue.task.done", a.taskId)).toEqual([]);
      // 下一拍它恢复了：照常收尾。
      state.throwsFor = "";
      await picky.tick();
      expect(await statusOf(database.db, a.taskId), dumpWarnings(picky.app)).toBe("done");
      expect(
        (await queueEvents(database.db, "queue.task.done", a.taskId))[0]?.payload,
      ).toMatchObject({
        outcome: "merged",
      });
    } finally {
      await picky.stop();
    }
  }, 120_000);
});
