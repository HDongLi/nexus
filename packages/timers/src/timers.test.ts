import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeClockTimers } from "./fake.ts";
import { createRealTimers } from "./real.ts";

/**
 * 定时器小包的单元测试（2026-11-30 第 6 片第二波，设计 06b「定时器小包」）。不碰数据库、不起进程；
 * 真实现只验「到点兑现、每一个都 unref、清掉不再醒」，用几毫秒的真定时器。
 */

afterEach(() => {
  vi.restoreAllMocks();
});

describe("真定时器", () => {
  it("到点兑现；每一个都 unref——定时器不许吊住平台进程", async () => {
    const unrefs: boolean[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const timer = realSetTimeout(fn, ms);
      vi.spyOn(timer, "unref").mockImplementation(() => {
        unrefs.push(true);
        return timer;
      });
      return timer;
    }) as typeof globalThis.setTimeout);
    const timers = createRealTimers();
    const fired: string[] = [];
    timers.set(() => fired.push("a"), 1);
    timers.set(() => fired.push("b"), 1);
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    expect(fired.sort()).toEqual(["a", "b"]);
    expect(unrefs).toEqual([true, true]);
  });

  it("清掉之后不再醒来；同一个句柄清两次不抛", async () => {
    const timers = createRealTimers();
    let fired = 0;
    const handle = timers.set(() => {
      fired += 1;
    }, 1);
    timers.clear(handle);
    timers.clear(handle);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fired).toBe(0);
  });

  it("清一个句柄不碰别的：两只定时器清掉前一只，后一只照醒", async () => {
    const timers = createRealTimers();
    const fired: number[] = [];
    const first = timers.set(() => fired.push(1), 1);
    timers.set(() => fired.push(2), 1);
    timers.clear(first);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fired).toEqual([2]);
  });
});

describe("假定时器", () => {
  it("没拨到点不醒；拨到点才放，时钟跟着拨", () => {
    const start = new Date("2026-11-29T00:00:00.000Z");
    const { clock, timers } = createFakeClockTimers(start);
    const fired: number[] = [];
    timers.set(() => fired.push(1), 10_000);
    clock.tick(9_999);
    expect(fired).toEqual([]);
    clock.tick(1);
    expect(fired).toEqual([1]);
    expect(clock.now().toISOString()).toBe("2026-11-29T00:00:10.000Z");
  });

  it("到点的按登记次序放；放的时候新登记的留给下一次拨", () => {
    const { clock, timers } = createFakeClockTimers();
    const order: string[] = [];
    timers.set(() => {
      order.push("first");
      // 放的当中又登记一只已经到点的：不在这一次拨里连锁放完。
      timers.set(() => order.push("nested"), 0);
    }, 5);
    timers.set(() => order.push("second"), 5);
    clock.tick(5);
    expect(order).toEqual(["first", "second"]);
    expect(timers.pendingCount()).toBe(1);
    clock.tick(0);
    expect(order).toEqual(["first", "second", "nested"]);
    expect(timers.pendingCount()).toBe(0);
  });

  it("clear 摘掉之后不再放；摘一个不碰别的", () => {
    const { clock, timers } = createFakeClockTimers();
    const fired: string[] = [];
    const gone = timers.set(() => fired.push("gone"), 1);
    timers.set(() => fired.push("kept"), 1);
    expect(timers.pendingCount()).toBe(2);
    timers.clear(gone);
    timers.clear(gone);
    expect(timers.pendingCount()).toBe(1);
    clock.tick(1);
    expect(fired).toEqual(["kept"]);
  });

  it("拨过头一回放掉所有到点的，次序是登记的先后", () => {
    const { clock, timers } = createFakeClockTimers();
    const order: string[] = [];
    timers.set(() => order.push("late"), 100);
    timers.set(() => order.push("early"), 10);
    timers.set(() => order.push("never"), 1_000);
    clock.tick(500);
    expect(order).toEqual(["late", "early"]);
  });

  it("now() 每次回一个新的 Date：调用方改它不会拨动这只时钟", () => {
    const { clock } = createFakeClockTimers();
    const taken = clock.now();
    taken.setFullYear(2000);
    expect(clock.now().getFullYear()).not.toBe(2000);
  });

  it("缺省的起始时刻是 2026-11-29T00:00:00Z（会话、队列两份旧拷贝的缺省，原样搬来）", () => {
    const { clock } = createFakeClockTimers();
    expect(clock.now().toISOString()).toBe("2026-11-29T00:00:00.000Z");
  });
});
