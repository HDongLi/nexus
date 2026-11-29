import type { TimerHandle, Timers } from "@nexus/sessions";

/**
 * 单元测试的拨表时钟加假定时器（设计 05「测试怎么不踩审查 D-02 的坑」：队列的 testing/ 里放一份
 * 同会话模块 createFakeClockTimers 的小件）。断言挂着的定时器个数，不睡固定时长。只有测试会 import。
 */

export interface FakeClock {
  now(): Date;
  /** 拨快 ms 毫秒；路上到点的定时器按登记次序放。 */
  tick(ms: number): void;
}

export interface FakeTimers extends Timers {
  /** 还挂着多少个定时器（断言「清干净了」用）。 */
  pendingCount(): number;
}

interface Scheduled {
  handle: TimerHandle;
  at: number;
  callback: () => void;
}

export function createFakeClockTimers(start: Date = new Date("2026-11-29T00:00:00.000Z")): {
  clock: FakeClock;
  timers: FakeTimers;
} {
  let current = start.getTime();
  let counter = 0;
  const scheduled: Scheduled[] = [];

  return {
    clock: {
      now: () => new Date(current),
      tick(ms) {
        current += ms;
        // 先把到点的摘出来再放：放的时候可能又登记新的，新一轮的到点留给下一次拨。
        const due = scheduled.filter((timer) => timer.at <= current);
        for (const timer of due) {
          const index = scheduled.indexOf(timer);
          if (index >= 0) scheduled.splice(index, 1);
          timer.callback();
        }
      },
    },
    timers: {
      set(callback, delayMs) {
        counter += 1;
        const handle = { id: counter };
        scheduled.push({ handle, at: current + delayMs, callback });
        return handle;
      },
      clear(handle) {
        const index = scheduled.findIndex((timer) => timer.handle.id === handle.id);
        if (index >= 0) scheduled.splice(index, 1);
      },
      pendingCount: () => scheduled.length,
    },
  };
}
