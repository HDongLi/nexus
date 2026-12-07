import { describe, expect, it } from "vitest";
import {
  secondsUntilNextUtcDay,
  secondsUntilNextUtcMinute,
  tokenChangesOf,
  usedTodayOf,
  utcDayOf,
  utcMinuteOf,
} from "./limits.ts";

describe("UTC 窗口键与 Retry-After 计算（AT-06、AT-14）", () => {
  it("按 UTC 切分分钟键与日键，跨越 UTC 零点立即切换", () => {
    const before = new Date("2026-12-07T23:59:59.999Z");
    const after = new Date("2026-12-08T00:00:00.000Z");

    expect(utcMinuteOf(before)).toBe("2026-12-07T23:59");
    expect(utcDayOf(before)).toBe("2026-12-07");
    expect(utcMinuteOf(after)).toBe("2026-12-08T00:00");
    expect(utcDayOf(after)).toBe("2026-12-08");
  });

  it("secondsUntilNextUtcMinute 向上取整落在 1..60 且拨表后必然跨分钟", () => {
    const cases: Array<[string, number]> = [
      ["2026-12-07T08:15:00.000Z", 60],
      ["2026-12-07T08:15:00.001Z", 60],
      ["2026-12-07T08:15:29.500Z", 31],
      ["2026-12-07T08:15:30.000Z", 30],
      ["2026-12-07T08:15:59.000Z", 1],
      ["2026-12-07T08:15:59.999Z", 1],
    ];
    for (const [iso, expected] of cases) {
      const now = new Date(iso);
      const retry = secondsUntilNextUtcMinute(now);
      expect(retry, iso).toBe(expected);
      const next = new Date(now.getTime() + retry * 1000);
      expect(utcMinuteOf(next), `after +${String(retry)}s from ${iso}`).not.toBe(utcMinuteOf(now));
    }
  });

  it("secondsUntilNextUtcDay 向上取整落在 1..86400 且拨表后必然跨 UTC 日", () => {
    const cases: Array<[string, number]> = [
      ["2026-12-07T00:00:00.000Z", 86_400],
      ["2026-12-07T23:59:00.000Z", 60],
      ["2026-12-07T23:59:59.000Z", 1],
      ["2026-12-07T23:59:59.999Z", 1],
    ];
    for (const [iso, expected] of cases) {
      const now = new Date(iso);
      const retry = secondsUntilNextUtcDay(now);
      expect(retry, iso).toBe(expected);
      const next = new Date(now.getTime() + retry * 1000);
      expect(utcDayOf(next), `after +${String(retry)}s from ${iso}`).not.toBe(utcDayOf(now));
    }
  });

  it("usedTodayOf 同日返回计数，跨日或未使用归 0", () => {
    const today = new Date("2026-12-07T12:00:00.000Z");
    const tomorrow = new Date("2026-12-08T00:00:00.000Z");
    expect(usedTodayOf({ dailyWindow: "2026-12-07", dailyCount: 7 }, today)).toBe(7);
    expect(usedTodayOf({ dailyWindow: "2026-12-07", dailyCount: 7 }, tomorrow)).toBe(0);
    expect(usedTodayOf({ dailyWindow: "", dailyCount: 0 }, today)).toBe(0);
  });
});

describe("令牌变更对比 tokenChangesOf（AT-06）", () => {
  const base = { name: "Billing", rateLimitPerMinute: 10, dailyLimit: 100 };

  it("三项均未变化返回 undefined", () => {
    expect(tokenChangesOf(base, { ...base })).toBeUndefined();
  });

  it("逐项记录 { from, to }，含 null 切换与仅大小写变更", () => {
    expect(
      tokenChangesOf(base, { name: "billing", rateLimitPerMinute: null, dailyLimit: 500 }),
    ).toEqual({
      name: { from: "Billing", to: "billing" },
      rateLimitPerMinute: { from: 10, to: null },
      dailyLimit: { from: 100, to: 500 },
    });
    expect(tokenChangesOf(base, { ...base, dailyLimit: null })).toEqual({
      dailyLimit: { from: 100, to: null },
    });
  });
});
