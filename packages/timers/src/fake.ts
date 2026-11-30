import type { TimerHandle, Timers } from "./real.ts";

/**
 * 测试用的拨表时钟加假定时器（设计 06b「定时器小包」）。会话、队列、服务器三个模块和队列的集成现场
 * 各有过一份同形状的拷贝，这一份把它们合成一份；只有测试会 import。
 *
 * tick 先拨时钟再放定时器：到点的一件一件放，超时和没响应的提醒不用真等（规格 A-14、A-22）。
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

/**
 * 缺省的起始时刻沿用会话、队列两份旧拷贝的缺省（2026-11-29）。用到时钟绝对值的测试自己把起点传进来；
 * 旧的服务器模块那一份缺省是 2026-11-30，它的测试都只取相对时间，合过来不受影响。
 */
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
