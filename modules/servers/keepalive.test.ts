import { describe, expect, it } from "vitest";
import { createKeepalive } from "./keepalive.ts";
import { createFakeClockTimers } from "./testing/timers.ts";

/**
 * 验活的重估、互斥、关停（规格 RL-21；设计 06a「验活」）：假定时器，断言挂着的定时器个数，不睡固定时长。
 * 「探一台、记一次」的活是桩，这里不碰数据库、不碰执行器。
 */

interface Round {
  signal: AbortSignal;
  roundId: string;
}

function harness(options: { run?: (round: Round) => Promise<void> } = {}) {
  const { clock, timers } = createFakeClockTimers();
  const state = { should: false };
  const errors: Array<{ info: Record<string, unknown>; message: string }> = [];
  const rounds: Round[] = [];
  const keepalive = createKeepalive({
    runRound: async (round) => {
      rounds.push(round);
      await options.run?.(round);
    },
    shouldRun: async () => state.should,
    timers,
    keepaliveMs: 180_000,
    shutdownWaitMs: 2_000,
    log: {
      warn: (info, message) => errors.push({ info, message }),
      error: (info, message) => errors.push({ info, message }),
    },
  });
  return {
    keepalive,
    clock,
    timers,
    rounds,
    errors,
    setShould: (should: boolean) => {
      state.should = should;
    },
  };
}

/** 一个可以放手控制的桩：等到 release 才返回。 */
function gate(): { wait: () => Promise<void>; release: () => void } {
  let open: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait: () => promise, release: () => open?.() };
}

describe("约不约（规格 RL-21；设计 06a 裁决第 9 题）", () => {
  it("两个条件有一个假就不约：没配钥匙、或没有配了档案的服务器", async () => {
    const h = harness();
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.keepalive.state()).toEqual({ scheduled: false, running: false });
    h.setShould(true);
    h.setShould(false);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(0);
  });

  it("两个条件都真才约；约着的不因 sync 重新计时", async () => {
    const h = harness();
    h.setShould(true);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.keepalive.state()).toEqual({ scheduled: true, running: false });
    // 过了 100 秒又 sync 一回：不重新计时，仍在从第一次算起的 180 秒到点。
    h.clock.tick(100_000);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(1);
    h.clock.tick(79_999);
    await h.keepalive.whenIdle();
    expect(h.rounds).toHaveLength(0);
    h.clock.tick(1);
    await h.keepalive.whenIdle();
    expect(h.rounds).toHaveLength(1);
  });

  it("条件变假而约着：sync 清掉定时器", async () => {
    const h = harness();
    h.setShould(true);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(1);
    h.setShould(false);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.keepalive.state().scheduled).toBe(false);
  });

  it("一轮在跑时 sync 什么都不做；轮末那一次补上", async () => {
    const g = gate();
    const h = harness({ run: () => g.wait() });
    h.setShould(true);
    await h.keepalive.sync();
    h.clock.tick(180_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.keepalive.state()).toEqual({ scheduled: false, running: true });
    h.setShould(false);
    await h.keepalive.sync();
    expect(h.rounds).toHaveLength(1);
    g.release();
    await h.keepalive.whenIdle();
    // 轮末的重估看到条件已假：不再约。
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.keepalive.state()).toEqual({ scheduled: false, running: false });
  });

  it("一轮跑完条件仍真：轮末约下一轮，始终只挂着一个", async () => {
    const h = harness();
    h.setShould(true);
    await h.keepalive.sync();
    await h.keepalive.runRound();
    expect(h.rounds).toHaveLength(1);
    expect(h.timers.pendingCount()).toBe(1);
    h.clock.tick(180_000);
    await h.keepalive.whenIdle();
    expect(h.rounds).toHaveLength(2);
    expect(h.timers.pendingCount()).toBe(1);
    for (const round of h.rounds) expect(round.roundId).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(h.rounds.map((round) => round.roundId)).size).toBe(2);
  });
});

describe("互斥", () => {
  it("一轮卡在桩上时再叫跑一轮：不叠一轮，等的是同一轮", async () => {
    const g = gate();
    const h = harness({ run: () => g.wait() });
    const first = h.keepalive.runRound();
    await Promise.resolve();
    const second = h.keepalive.runRound();
    expect(h.keepalive.state().running).toBe(true);
    g.release();
    await Promise.all([first, second]);
    expect(h.rounds).toHaveLength(1);
    expect(h.keepalive.state()).toEqual({ scheduled: false, running: false });
  });
});

describe("关停（规格 RL-21：关停时清掉）", () => {
  it("约着的定时器清掉；关停之后 sync 不再约", async () => {
    const h = harness();
    h.setShould(true);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(1);
    await h.keepalive.shutdown();
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.keepalive.state()).toEqual({ scheduled: false, running: false });
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(0);
  });

  it("一轮在跑时关停：中止它（在跑的那一轮看到 signal 被中止），等它收手，定时器队列是空的", async () => {
    const h = harness({
      run: (round) =>
        new Promise<void>((resolve) => {
          round.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    });
    h.setShould(true);
    await h.keepalive.sync();
    h.clock.tick(180_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.keepalive.state().running).toBe(true);
    const stopping = h.keepalive.shutdown();
    expect(h.timers.pendingCount(), "等待用的定时器登记着").toBe(1);
    await stopping;
    expect(h.rounds[0]?.signal.aborted).toBe(true);
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.keepalive.state()).toEqual({ scheduled: false, running: false });
  });

  it("在跑的那一轮 2 秒内没收手：关停到点就返回，等待用的定时器清掉，之后 sync 也不再约", async () => {
    const g = gate();
    const h = harness({ run: () => g.wait() });
    const flight = h.keepalive.runRound();
    await Promise.resolve();
    let returned = false;
    const stopping = h.keepalive.shutdown().then(() => {
      returned = true;
    });
    expect(h.timers.pendingCount()).toBe(1);
    h.clock.tick(2_000);
    await stopping;
    expect(returned).toBe(true);
    expect(h.timers.pendingCount()).toBe(0);
    await h.keepalive.sync();
    expect(h.timers.pendingCount()).toBe(0);
    g.release();
    await flight;
  });
});
