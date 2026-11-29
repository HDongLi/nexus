import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  countingRepo,
  dispatchTask,
  receiptFrom,
  sandboxDir,
  viewOf,
  waitAgentEntryAfter,
  waitReceipts,
  waitTaskRunning,
  waitTurnEnds,
} from "./testing/queue-dispatch.ts";
import { hangingGit, isMergeCall } from "./testing/queue-git.ts";
import {
  act,
  enqueue,
  enqueuedId,
  queueEvents,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStageOptions,
} from "./testing/queue-stage.ts";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { startReceiptBridge, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { bareMain, commitIn, mutableGit, newProject, recordingGit } from "./testing/sandboxes.ts";
import { capturingLauncher, entryRows } from "./testing/sessions.ts";

/**
 * 定时器、关停、启动对账（规格 Q-45、Q-47、Q-48、Q-30、Q-33）。每一景自己一个库：定时器队列空不空、
 * 关停后叫不醒，都要「除了它没有别的在途任务」才说得清。假定时器拨表；「10 秒内返回」量的是真时间。
 */

let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let captured: Array<NodeJS.ProcessEnv>;
/** 回环桥转给谁：最近装起来的那个应用（每个现场一个库，凭据只在自己的库里认）。 */
let anyApp: TestApp["app"];

beforeAll(async () => {
  roots = projectRoots();
  captured = [];
  bridge = await startReceiptBridge(() => anyApp);
}, 30_000);

afterAll(async () => {
  await bridge.close();
  await roots.removeAll();
});

/** 自己一个库的现场：用完连库一起收。 */
async function solo(options: QueueStageOptions = {}) {
  const own = await createTestDatabase();
  const stage = await stageQueue(own.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher(captured) },
    ...options,
  });
  anyApp = stage.app.app;
  return {
    own,
    stage,
    close: async (): Promise<void> => {
      await stage.stop();
      await own.close();
    },
  };
}

describe("按需醒来（Q-45）", () => {
  it("没有未收场的任务：定时器队列是空的；入队一条：立刻多一拍，之后每 10 秒一拍；最后一条收场后不再约；关停后是空的", async () => {
    const counter = countingRepo();
    const { own, stage, close } = await solo({ repo: counter.repo });
    try {
      const p = await newProject(stage.h, "q45");
      expect(stage.timers.pendingCount()).toBe(0);
      expect(stage.app.queue.dispatcher.state()).toEqual({
        scheduled: false,
        running: false,
        wakePending: false,
      });
      const before = counter.ticks();
      const taskId = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: "看定时器的活" }),
      );
      expect(stage.timers.pendingCount(), "入队立刻多一拍（0 毫秒的叫醒）").toBe(1);
      expect(stage.timers.fire()).toBe(1);
      await stage.app.queue.dispatcher.whenIdle();
      expect(counter.ticks()).toBe(before + 1);
      expect(stage.timers.pendingCount(), "跑完约下一拍").toBe(1);
      stage.clock.tick(9_999);
      expect(stage.timers.fire()).toBe(0);
      stage.clock.tick(1);
      expect(stage.timers.fire()).toBe(1);
      await stage.app.queue.dispatcher.whenIdle();
      expect(counter.ticks()).toBe(before + 2);
      expect(stage.timers.pendingCount()).toBe(1);
      // 最后一条收场（取消在跑的）：处置完那一拍之后不再约，上一拍约下的那一只也收掉。
      // 先等派发时那一句的回声结束：处置那一拍看到会话还在处理会跳过，定时器就还约着。
      const occupied = (await taskRow(own.db, taskId))?.sandbox_id ?? "";
      await waitAgentEntryAfter(stage, occupied, 1);
      await waitTurnEnds(stage, occupied);
      expect((await act(stage.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(200);
      expect(stage.timers.fire(), "取消带沙盒的任务也叫醒一拍").toBe(1);
      await stage.app.queue.dispatcher.whenIdle();
      expect(counter.ticks()).toBe(before + 3);
      expect(stage.timers.pendingCount(), "一条活都没有时不留定时器").toBe(0);
      // 关停：再入一条让定时器约着；关停之后定时器队列是空的，叫不醒，在途任务的状态没变。
      const again = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: "关停时还在跑的活" }),
      );
      expect(stage.timers.fire()).toBe(1);
      await stage.app.queue.dispatcher.whenIdle();
      // 派发跨拍：那一拍里助手没就绪的话它还在排队，等到在跑再关停（关停不改在途任务的状态，断言的是「在跑的没变」）。
      await waitTaskRunning(stage, again);
      expect(stage.timers.pendingCount()).toBe(1);
      await stage.app.queue.service.shutdown();
      expect(stage.timers.pendingCount()).toBe(0);
      expect(stage.app.queue.dispatcher.state().scheduled).toBe(false);
      stage.app.queue.dispatcher.wake();
      expect(stage.timers.pendingCount()).toBe(0);
      expect(await statusOf(own.db, again)).toBe("running");
    } finally {
      await close();
    }
  }, 120_000);
});

describe("平台关停（Q-47）", () => {
  it("一拍卡在合入的桩上时关停：桩放开后这一拍跑完，关停在 10 秒内返回；定时器队列是空的", async () => {
    const hang = hangingGit(isMergeCall);
    const { own, stage, close } = await solo({ git: hang.runner });
    try {
      const p = await newProject(stage.h, "q47a");
      const run = await dispatchTask(stage, p, "合入会卡住 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(stage, run.sessionId, 1);
      const flight = stage.tick();
      await hang.waitHanging();
      const startedAt = performance.now();
      const stopping = stage.app.queue.service.shutdown();
      expect(stage.timers.pendingCount(), "等待用的那只定时器登记着").toBe(1);
      hang.release();
      await flight;
      await stopping;
      const elapsed = performance.now() - startedAt;
      expect(elapsed, `关停等了 ${String(Math.round(elapsed))} 毫秒`).toBeLessThan(10_000);
      expect(await statusOf(own.db, run.taskId), dumpWarnings(stage.app)).toBe("done");
      expect(stage.timers.pendingCount()).toBe(0);
      expect(stage.app.queue.dispatcher.state().scheduled).toBe(false);
    } finally {
      hang.release();
      await close();
    }
  }, 120_000);

  it("卡住的那一拍 10 秒内没有放开：关停到点就返回，在途任务的状态没变", async () => {
    const hang = hangingGit(isMergeCall);
    const { own, stage, close } = await solo({ git: hang.runner });
    try {
      const p = await newProject(stage.h, "q47b");
      const run = await dispatchTask(stage, p, "合入一直卡着 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(stage, run.sessionId, 1);
      const flight = stage.tick();
      await hang.waitHanging();
      let returned = false;
      const stopping = stage.app.queue.service.shutdown().then(() => {
        returned = true;
      });
      stage.clock.tick(10_000);
      expect(stage.timers.fire(), "等待用的那只到点").toBe(1);
      await stopping;
      expect(returned).toBe(true);
      expect(await statusOf(own.db, run.taskId), "关停不改在途任务的状态").toBe("running");
      expect(stage.timers.pendingCount()).toBe(0);
      // 桩放开后这一拍照旧跑完：启动对账与关停都不动它，它自己收场。
      hang.release();
      await flight;
      expect(await statusOf(own.db, run.taskId)).toBe("done");
    } finally {
      hang.release();
      await close();
    }
  }, 120_000);
});

describe("平台启动时对账（Q-48、Q-30、Q-33）", () => {
  /** 装一台、关一台：同一个库、同一个仓库根，像平台重启。 */
  async function reboot(
    own: Awaited<ReturnType<typeof createTestDatabase>>,
    root: string,
    git?: QueueStageOptions["git"],
  ) {
    const stage = await stageQueue(own.db, root, {
      apiBase: bridge.base,
      sessions: { launcher: capturingLauncher(captured) },
      ...(git === undefined ? {} : { git }),
    });
    anyApp = stage.app.app;
    return stage;
  }

  it("在跑的任务置等人，原因含「重启」，分支上的提交还在、不合入；排队的那条照常派出", async () => {
    const own = await createTestDatabase();
    const root = await roots.fresh();
    const before = await reboot(own, root);
    const p = await newProject(before.h, "q48");
    const run = await dispatchTask(before, p, "重启的时候正在做");
    await waitAgentEntryAfter(before, run.sandboxId, 1);
    await waitTurnEnds(before, run.sandboxId);
    await commitIn(
      sandboxDir(before, p.projectId, (await viewOf(before, p, run.sandboxId)).task),
      "重启前的一笔",
    );
    const queuedId = enqueuedId(
      await enqueue(before.app.app, p.cookie, p.projectId, { text: "重启前排上的 FAKE_ASK" }),
    );
    await before.stop();
    // 重启。
    const calls: string[][] = [];
    const after = await reboot(own, root, recordingGit(calls, mutableGit().runner));
    try {
      const row = await taskRow(own.db, run.taskId);
      expect(row?.status, dumpWarnings(after.app)).toBe("waiting");
      expect(row?.reason).toContain("重启");
      expect((await viewOf(after, p, run.sandboxId)).ahead, "提交还在").toBe(1);
      expect(calls.filter(isMergeCall)).toHaveLength(0);
      expect(
        (await queueEvents(own.db, "queue.task.waiting", run.taskId))[0]?.payload,
      ).toMatchObject({
        cause: "restart",
      });
      await waitTaskRunning(after, queuedId);
      expect(await statusOf(own.db, queuedId), "对完立刻跑一拍：排队的那条派出").toBe("running");
    } finally {
      await after.stop();
      await own.close();
    }
  }, 120_000);

  it("重启前代理已交过一份 done：对账后任务在等人，不合入；点继续后代理不再交回执：任务一直在跑", async () => {
    const own = await createTestDatabase();
    const root = await roots.fresh();
    const before = await reboot(own, root);
    const p = await newProject(before.h, "q33");
    const run = await dispatchTask(before, p, "重启前交过回执");
    await waitAgentEntryAfter(before, run.sandboxId, 1);
    await waitTurnEnds(before, run.sandboxId);
    await commitIn(
      sandboxDir(before, p.projectId, (await viewOf(before, p, run.sandboxId)).task),
      "重启前的一笔",
    );
    await receiptFrom(before, captured, run.sessionId, { status: "done", report: "重启前交的" });
    const head = await bareMain(before.h, p.projectId);
    await before.stop();
    // 重启。
    const calls: string[][] = [];
    const after = await reboot(own, root, recordingGit(calls, mutableGit().runner));
    try {
      expect(await statusOf(own.db, run.taskId)).toBe("waiting");
      expect((await act(after.app.app, p.cookie, p.projectId, run.taskId, "resume")).status).toBe(
        200,
      );
      expect(await statusOf(own.db, run.taskId)).toBe("running");
      const lastHuman = (await entryRows(own.db, run.sessionId))
        .filter((entry) => entry.kind === "user")
        .at(-1);
      await waitAgentEntryAfter(after, run.sandboxId, lastHuman?.seq ?? 0);
      await waitTurnEnds(after, run.sandboxId);
      for (let i = 0; i < 3; i += 1) {
        after.clock.tick(10_000);
        await after.tick();
      }
      const row = await taskRow(own.db, run.taskId);
      expect(row?.status, dumpWarnings(after.app)).toBe("running");
      expect(calls.filter(isMergeCall)).toHaveLength(0);
      expect(await bareMain(after.h, p.projectId)).toBe(head);
    } finally {
      await after.stop();
      await own.close();
    }
  }, 120_000);
});
