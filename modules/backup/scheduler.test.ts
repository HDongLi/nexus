import { createFakeClockTimers } from "@nexus/timers";
import { describe, expect, it } from "vitest";
import { createBackupScheduler, nextScheduledRunAt } from "./scheduler.ts";

describe("每日定时算时纯函数（规格 BK-10）", () => {
  it("当日早于 04:33 预约当日 04:33；等于或晚于 04:33 预约次日 04:33；跨年正确滚动", () => {
    const before = new Date(2026, 11, 6, 4, 30, 0, 0);
    expect(nextScheduledRunAt(before, 4, 33)).toEqual(new Date(2026, 11, 6, 4, 33, 0, 0));

    const exact = new Date(2026, 11, 6, 4, 33, 0, 0);
    expect(nextScheduledRunAt(exact, 4, 33)).toEqual(new Date(2026, 11, 7, 4, 33, 0, 0));

    const after = new Date(2026, 11, 6, 10, 0, 0, 0);
    expect(nextScheduledRunAt(after, 4, 33)).toEqual(new Date(2026, 11, 7, 4, 33, 0, 0));

    const yearEnd = new Date(2026, 11, 31, 23, 59, 0, 0);
    expect(nextScheduledRunAt(yearEnd, 4, 33)).toEqual(new Date(2027, 0, 1, 4, 33, 0, 0));
  });
});

describe("BackupScheduler 定时预约与关停清理（规格 BK-10、BK-11）", () => {
  it("启动预约当日 04:33，拨表触发后收场再约次日；关停清空定时器队列", async () => {
    const start = new Date(2026, 11, 6, 4, 30, 0, 0);
    const { clock, timers } = createFakeClockTimers(start);
    let fired = 0;

    const scheduler = createBackupScheduler({
      timers,
      now: clock.now,
      enabled: true,
      hour: 4,
      minute: 33,
      trigger: async () => {
        fired += 1;
      },
      log: { warn: () => undefined, error: () => undefined },
    });

    scheduler.start();
    expect(timers.pendingCount()).toBe(1);
    expect(scheduler.info()).toEqual({
      enabled: true,
      hour: 4,
      minute: 33,
      nextRunAt: new Date(2026, 11, 6, 4, 33, 0, 0).toISOString(),
    });

    clock.tick(3 * 60_000);
    await Promise.resolve();
    await Promise.resolve();

    expect(fired).toBe(1);
    expect(timers.pendingCount()).toBe(1);
    expect(scheduler.info().nextRunAt).toBe(new Date(2026, 11, 7, 4, 33, 0, 0).toISOString());

    scheduler.stop();
    expect(timers.pendingCount()).toBe(0);
    expect(scheduler.info().nextRunAt).toBe("");
    clock.tick(24 * 3_600_000);
    await Promise.resolve();
    expect(fired).toBe(1);
  });

  it("禁用时不挂任何定时器", () => {
    const { clock, timers } = createFakeClockTimers(new Date(2026, 11, 6, 4, 30, 0, 0));
    const scheduler = createBackupScheduler({
      timers,
      now: clock.now,
      enabled: false,
      hour: 4,
      minute: 33,
      trigger: async () => undefined,
      log: { warn: () => undefined, error: () => undefined },
    });
    scheduler.start();
    expect(timers.pendingCount()).toBe(0);
    expect(scheduler.info().nextRunAt).toBe("");
  });
});
