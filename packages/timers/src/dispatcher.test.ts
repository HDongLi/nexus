import { describe, expect, it } from "vitest";
import { createDispatcher } from "./dispatcher.ts";
import type { ThrottleLog } from "./throttle.ts";
import { createFakeClockTimers } from "./fake.ts";

/**
 * 派发器的定时器、互斥、叫醒、关停（规格 Q-22、Q-45、Q-47、Q-49）：假定时器，断言挂着的定时器个数，2026-12-03（T-0089）从队列模块原样搬来，
 * 不睡固定时长。一拍的活和「还有没有活」都是桩，这里不碰数据库、不碰派发的业务。
 */

function harness(options: { busy?: boolean; tick?: () => Promise<void> } = {}) {
  const { clock, timers } = createFakeClockTimers();
  const errors: string[] = [];
  const state = { busy: options.busy ?? false };
  let ticks = 0;
  const log: ThrottleLog = {
    warn: () => undefined,
    error: (_info, message) => {
      errors.push(message);
    },
  };
  const dispatcher = createDispatcher({
    runTick: async () => {
      ticks += 1;
      await options.tick?.();
    },
    hasOpenWork: async () => state.busy,
    timers,
    tickMs: 10_000,
    shutdownWaitMs: 10_000,
    log,
  });
  return {
    dispatcher,
    clock,
    timers,
    errors,
    ticks: () => ticks,
    setBusy: (busy: boolean) => {
      state.busy = busy;
    },
  };
}

/** 一个可以放手控制的桩：等到 release 才返回。 */
function gate(): { wait: () => Promise<void>; release: () => void; released: () => boolean } {
  let open: (() => void) | undefined;
  let isOpen = false;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    wait: () => promise,
    release: () => {
      isOpen = true;
      open?.();
    },
    released: () => isOpen,
  };
}

describe("按需醒来（规格 Q-45）", () => {
  it("没有未收场的任务：定时器队列是空的；跑一拍也不约", async () => {
    const h = harness({ busy: false });
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.dispatcher.state()).toEqual({ scheduled: false, running: false, wakePending: false });
    await h.dispatcher.runTick();
    expect(h.ticks()).toBe(1);
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.dispatcher.state().scheduled).toBe(false);
  });

  it("有活：一拍跑完约下一拍，定时器到点再跑一拍、跑完再约（始终只挂着一个）", async () => {
    const h = harness({ busy: true });
    await h.dispatcher.runTick();
    expect(h.ticks()).toBe(1);
    expect(h.timers.pendingCount()).toBe(1);
    // 没到点：拨 9 秒不多跑。
    h.clock.tick(9_000);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(1);
    h.clock.tick(1_000);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(2);
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.dispatcher.state().scheduled).toBe(true);
  });

  it("叫醒：没在跑就约一只 0 毫秒的定时器，下一轮就跑一拍；跑完照常约下一拍", async () => {
    const h = harness({ busy: true });
    h.dispatcher.wake();
    // 叫醒不直接起拍：挂着的是一只 0 毫秒的定时器（2026-11-29 实现定下，见 dispatcher.ts）。
    expect(h.ticks()).toBe(0);
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.dispatcher.state().scheduled).toBe(true);
    // 连叫两声也只挂一只。
    h.dispatcher.wake();
    expect(h.timers.pendingCount()).toBe(1);
    h.clock.tick(0);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(1);
    expect(h.timers.pendingCount()).toBe(1);
  });

  it("挂着叫醒的定时器时直接跑一拍：那一拍把它覆盖了，跑完不多跑", async () => {
    const h = harness({ busy: true });
    h.dispatcher.wake();
    await h.dispatcher.runTick();
    expect(h.ticks()).toBe(1);
    // 之后每 10 秒的那只到点各跑一拍：6 拍，没有多出来的那一拍（叫醒的那只被这一拍覆盖了）。
    for (let i = 0; i < 6; i += 1) {
      h.clock.tick(10_000);
      await h.dispatcher.whenIdle();
    }
    expect(h.ticks()).toBe(7);
  });

  it("最后一条收场后：一拍最后一个读数说没活了，不再约下一拍", async () => {
    const h = harness({ busy: true });
    await h.dispatcher.runTick();
    expect(h.timers.pendingCount()).toBe(1);
    h.setBusy(false);
    h.clock.tick(10_000);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(2);
    expect(h.timers.pendingCount()).toBe(0);
  });

  it("叫醒的那一拍把最后一条活收场：上一拍约下的那一只也收掉，定时器队列是空的", async () => {
    // 2026-11-29 实弹补：入队叫醒的那一拍跑完又被人取消时，10 秒那一只还挂着，白醒一回。
    const h = harness({ busy: true });
    await h.dispatcher.runTick();
    expect(h.timers.pendingCount()).toBe(1);
    h.setBusy(false);
    h.dispatcher.wake();
    expect(h.timers.pendingCount(), "此刻挂着两只：叫醒的和上一拍约下的").toBe(2);
    h.clock.tick(0);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(2);
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.dispatcher.state().scheduled).toBe(false);
  });
});

describe("不叠拍（规格 Q-22）", () => {
  it("一拍卡在挂起的桩上，期间叫醒两次：桩放开后总共只多跑一拍", async () => {
    const g = gate();
    let first = true;
    const h = harness({
      busy: true,
      tick: async () => {
        if (first) {
          first = false;
          return;
        }
        await g.wait();
      },
    });
    h.dispatcher.wake(); // 第一拍：叫醒的那只 0 毫秒定时器到点就跑，跑完约了一个定时器
    h.clock.tick(0);
    await h.dispatcher.whenIdle();
    h.clock.tick(10_000); // 第二拍卡在桩上
    await Promise.resolve();
    expect(h.dispatcher.state()).toMatchObject({ running: true, wakePending: false });
    h.dispatcher.wake();
    h.dispatcher.wake();
    expect(h.dispatcher.state()).toMatchObject({ running: true, wakePending: true });
    expect(h.timers.pendingCount()).toBe(0);
    g.release();
    await h.dispatcher.whenIdle();
    // 1（第一拍）+ 1（卡住的那拍）+ 1（补的一拍）：叫醒两次只补一拍。
    expect(h.ticks()).toBe(3);
    expect(h.dispatcher.state()).toEqual({ scheduled: true, running: false, wakePending: false });
    expect(h.timers.pendingCount()).toBe(1);
  });
});

describe("一拍的异常（规格 Q-49）", () => {
  it("这一拍抛了：记一条错误、派发器不停摆、照常约下一拍", async () => {
    let boom = true;
    const h = harness({
      busy: true,
      tick: async () => {
        if (boom) throw new Error("桩：这一拍炸了");
      },
    });
    await h.dispatcher.runTick();
    expect(h.errors).toHaveLength(1);
    expect(h.timers.pendingCount()).toBe(1);
    boom = false;
    h.clock.tick(10_000);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(2);
    expect(h.errors).toHaveLength(1);
  });
});

describe("关停（规格 Q-47）", () => {
  it("关停后定时器队列是空的，不再开新的；在途任务的状态不动（这里根本没有改状态的路）", async () => {
    const h = harness({ busy: true });
    await h.dispatcher.runTick();
    expect(h.timers.pendingCount()).toBe(1);
    await h.dispatcher.shutdown();
    expect(h.timers.pendingCount()).toBe(0);
    h.dispatcher.wake(); // 关停之后叫不醒：连 0 毫秒的定时器都不挂
    h.clock.tick(60_000);
    await h.dispatcher.whenIdle();
    expect(h.ticks()).toBe(1);
    expect(h.timers.pendingCount()).toBe(0);
  });

  it("一拍卡在桩上时关停：桩放开后这一拍跑完，等待用的定时器跟着清掉", async () => {
    const g = gate();
    const h = harness({ busy: true, tick: () => g.wait() });
    h.dispatcher.wake();
    h.clock.tick(0);
    await Promise.resolve();
    expect(h.dispatcher.state().running).toBe(true);
    const stopping = h.dispatcher.shutdown();
    // 等待用的定时器登记了一个；原来那一拍的定时器没来得及约（在跑时没有）。
    expect(h.timers.pendingCount()).toBe(1);
    g.release();
    await stopping;
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.ticks()).toBe(1);
  });

  it("一拍卡死不放：封顶 10 秒，到点关停也回，定时器不留", async () => {
    const g = gate();
    const h = harness({ busy: true, tick: () => g.wait() });
    h.dispatcher.wake();
    h.clock.tick(0);
    await Promise.resolve();
    const stopping = h.dispatcher.shutdown();
    h.clock.tick(10_000);
    await stopping;
    expect(h.timers.pendingCount()).toBe(0);
    expect(g.released()).toBe(false);
  });
});
