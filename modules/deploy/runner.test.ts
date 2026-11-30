import { createFakeClockTimers } from "@nexus/timers";
import { describe, expect, it } from "vitest";
import type { ReleaseRow } from "./repo.ts";
import { createRunner, type FlightControl } from "./runner.ts";

/**
 * 在途发布的登记表（设计 06b「发起与七步」里「发布在平台进程里怎么跑」；规格 RL-50、RL-51）。
 * 用假定时器，不碰数据库：每条在途的发布是一个异步的状态机，不留线程；总时限是一只定时器，关停时清。
 */

const release = (id: string): ReleaseRow => ({ id }) as ReleaseRow;

describe("登记表", () => {
  it("start 登记一条在途、约一只总时限的定时器；状态机跑完就出册、定时器清掉", async () => {
    const { timers } = createFakeClockTimers();
    const ran: string[] = [];
    const runner = createRunner({
      run: async (row) => {
        ran.push(row.id);
      },
      timers,
      totalMs: 1_000,
      shutdownWaitMs: 100,
      log: { warn: () => undefined, error: () => undefined },
    });
    runner.start(release("a"));
    expect(runner.state()).toMatchObject({ inFlight: 1, stopping: false });
    expect(timers.pendingCount(), "总时限那只定时器挂着").toBe(1);
    await runner.whenIdle();
    expect(ran).toEqual(["a"]);
    expect(runner.state().inFlight).toBe(0);
    expect(timers.pendingCount(), "收场时清掉总时限的定时器").toBe(0);
  });

  it("两条不同服务器、不同工程的发布各自并行", async () => {
    const { timers } = createFakeClockTimers();
    let finished = 0;
    const runner = createRunner({
      run: async () => {
        finished += 1;
      },
      timers,
      totalMs: 1_000,
      shutdownWaitMs: 100,
      log: { warn: () => undefined, error: () => undefined },
    });
    runner.start(release("a"));
    runner.start(release("b"));
    expect(runner.state().inFlight).toBe(2);
    await runner.whenIdle();
    expect(finished).toBe(2);
    expect(timers.pendingCount()).toBe(0);
  });

  it("总时限到点：中止那条在跑的命令（signal 翻成 aborted），stopping 仍是假", async () => {
    const { clock, timers } = createFakeClockTimers();
    let seen: FlightControl | undefined;
    const runner = createRunner({
      run: async (_row, control) => {
        seen = control;
        await new Promise<void>((resolve) => {
          control.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      timers,
      totalMs: 20 * 60_000,
      shutdownWaitMs: 100,
      log: { warn: () => undefined, error: () => undefined },
    });
    runner.start(release("a"));
    clock.tick(20 * 60_000 - 1);
    expect(seen?.signal.aborted).toBe(false);
    clock.tick(1);
    expect(seen?.signal.aborted).toBe(true);
    expect(seen?.stopping()).toBe(false);
    await runner.whenIdle();
  });

  it("关停：先置 stopping、清总时限的定时器、中止在跑的命令；状态机看到 stopping 就自己返回", async () => {
    const { clock, timers } = createFakeClockTimers();
    const seen: FlightControl[] = [];
    const runner = createRunner({
      run: async (_row, control) => {
        seen.push(control);
        await new Promise<void>((resolve) => {
          control.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      timers,
      totalMs: 20 * 60_000,
      shutdownWaitMs: 2_000,
      log: { warn: () => undefined, error: () => undefined },
    });
    runner.start(release("a"));
    await runner.shutdown();
    expect(seen[0]?.signal.aborted).toBe(true);
    expect(seen[0]?.stopping()).toBe(true);
    expect(runner.state()).toMatchObject({ inFlight: 0, stopping: true });
    // 等待用的定时器也登记：那条状态机收手了，它就清掉，关停后定时器队列是空的（规格 RL-51）。
    expect(timers.pendingCount()).toBe(0);
    void clock;
  });

  it("关停时状态机不收手：至多等 shutdownWaitMs 就放，等待用的定时器到点即清", async () => {
    const { clock, timers } = createFakeClockTimers();
    let done = false;
    const runner = createRunner({
      run: async () => {
        await new Promise<void>((resolve) => {
          timers.set(resolve, 60_000);
        });
        done = true;
      },
      timers,
      totalMs: 20 * 60_000,
      shutdownWaitMs: 2_000,
      log: { warn: () => undefined, error: () => undefined },
    });
    runner.start(release("a"));
    expect(timers.pendingCount()).toBe(2);
    const stopping = runner.shutdown();
    clock.tick(2_000);
    await stopping;
    expect(done).toBe(false);
    expect(runner.state().stopping).toBe(true);
    clock.tick(60_000);
    await Promise.resolve();
    expect(done).toBe(true);
    expect(timers.pendingCount()).toBe(0);
  });

  it("关停之后 start 不再起状态机；状态机自己抛了错只记日志，照样出册", async () => {
    const { timers } = createFakeClockTimers();
    const errors: string[] = [];
    let ran = 0;
    const runner = createRunner({
      run: async () => {
        ran += 1;
        if (ran === 1) throw new Error("状态机炸了");
      },
      timers,
      totalMs: 1_000,
      shutdownWaitMs: 100,
      log: {
        warn: () => undefined,
        error: (_info, message) => errors.push(message),
      },
    });
    runner.start(release("a"));
    await runner.whenIdle();
    expect(errors).toEqual(["这条发布的状态机没有跑完"]);
    await runner.shutdown();
    runner.start(release("b"));
    expect(ran).toBe(1);
    expect(runner.state().inFlight).toBe(0);
  });
});
