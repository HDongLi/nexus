import type { TokenChanges } from "./events.ts";

/**
 * 托管应用任务投递模块的纯函数：UTC 窗口键、Retry-After 计算、当日计数折算与局部更新 diff（AT-06、AT-14，2026-12-07）。
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** 当前时刻的 UTC 分钟窗口键（YYYY-MM-DDTHH:MM）。 */
export function utcMinuteOf(now: Date): string {
  return now.toISOString().slice(0, 16);
}

/** 当前时刻的 UTC 自然日窗口键（YYYY-MM-DD）。 */
export function utcDayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** 距离下一个 UTC 整分钟的向上取整秒数（范围 1..60）。 */
export function secondsUntilNextUtcMinute(now: Date): number {
  const msIntoMinute = now.getUTCSeconds() * 1000 + now.getUTCMilliseconds();
  const remainingMs = MINUTE_MS - msIntoMinute;
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

/** 距离下一个 UTC 零点（00:00:00Z）的向上取整秒数（范围 1..86400）。 */
export function secondsUntilNextUtcDay(now: Date): number {
  const msIntoDay =
    ((now.getUTCHours() * 60 + now.getUTCMinutes()) * 60 + now.getUTCSeconds()) * 1000 +
    now.getUTCMilliseconds();
  const remainingMs = DAY_MS - msIntoDay;
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

/** 按当前 UTC 自然日实时折算令牌今日已用额度；跨日未写入时反映为 0（AT-06）。 */
export function usedTodayOf(row: { dailyWindow: string; dailyCount: number }, now: Date): number {
  return row.dailyWindow === utcDayOf(now) ? row.dailyCount : 0;
}

export interface TokenEditableFields {
  name: string;
  rateLimitPerMinute: number | null;
  dailyLimit: number | null;
}

/** 对比更新前后的可改三项，无实质变化返回 undefined（AT-06：原值重发不写库、不发事件）。 */
export function tokenChangesOf(
  current: TokenEditableFields,
  merged: TokenEditableFields,
): TokenChanges | undefined {
  const changes: TokenChanges = {};
  if (current.name !== merged.name) {
    changes.name = { from: current.name, to: merged.name };
  }
  if (current.rateLimitPerMinute !== merged.rateLimitPerMinute) {
    changes.rateLimitPerMinute = {
      from: current.rateLimitPerMinute,
      to: merged.rateLimitPerMinute,
    };
  }
  if (current.dailyLimit !== merged.dailyLimit) {
    changes.dailyLimit = { from: current.dailyLimit, to: merged.dailyLimit };
  }
  return Object.keys(changes).length === 0 ? undefined : changes;
}
