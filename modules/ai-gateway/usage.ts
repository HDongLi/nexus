import type { TimerHandle } from "@nexus/timers";
import { fieldInvalid } from "./codes.ts";
import type { UsageSource } from "./events.ts";
import {
  addUtcDays,
  diffUtcDays,
  isValidUtcDay,
  normalizeAppSlug,
  normalizeCapability,
  utcDayOf,
} from "./rules.ts";
import type { UsageRecordRow } from "./schema.ts";
import type {
  UsageQueryInput,
  UsageRecordShape,
  UsageRecordsPageShape,
  UsageRecordsQueryInput,
  UsageSummaryShape,
} from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 用量聚合查询、明细游标分页与后台每日留存清扫（GW-49、GW-50，2026-12-06）。
 */

function toUsageRecordShape(row: UsageRecordRow): UsageRecordShape {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    usageDay: row.usageDay,
    appSlug: row.appSlug,
    path: row.path,
    capability: row.capability,
    model: row.model,
    providerSlug: row.providerSlug,
    stream: row.stream,
    status: row.status,
    latencyMs: row.latencyMs,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    totalTokens: row.totalTokens,
    usageSource: row.usageSource as UsageSource,
    note: row.note,
    requestId: row.requestId,
  };
}

export interface UsageService {
  getUsage(query: UsageQueryInput): Promise<UsageSummaryShape>;
  listUsageRecords(query: UsageRecordsQueryInput): Promise<UsageRecordsPageShape>;
  startSweeper(): void;
  runSweep(): Promise<number>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createUsageService(ctx: AiGatewayContext): UsageService {
  const { db, usageRepo, timers, tuning, limits, log } = ctx.deps;
  let timer: TimerHandle | undefined;
  let running = false;
  let stopping = false;
  let inFlight: Promise<number> | undefined;

  function clearTimer(): void {
    if (timer !== undefined) {
      timers.clear(timer);
      timer = undefined;
    }
  }

  function scheduleNext(): void {
    if (stopping || timer !== undefined) return;
    timer = timers.set(() => {
      timer = undefined;
      void runSweep();
    }, tuning.sweepIntervalMs);
  }

  function runSweep(): Promise<number> {
    if (running) return inFlight ?? Promise.resolve(0);
    if (stopping) return Promise.resolve(0);
    running = true;
    const flight = (async (): Promise<number> => {
      let totalDeleted = 0;
      try {
        const cutoff = new Date(ctx.now().getTime() - limits.usageRetentionDays * 86_400_000);
        while (!stopping) {
          const deleted = await usageRepo.deleteExpiredBatch(db, cutoff, tuning.sweepBatchSize);
          totalDeleted += deleted;
          if (deleted < tuning.sweepBatchSize) break;
        }
      } catch (err: unknown) {
        log.error({ err }, "AI 网关用量明细留存清扫失败");
      } finally {
        running = false;
        inFlight = undefined;
      }
      scheduleNext();
      return totalDeleted;
    })();
    inFlight = flight;
    return flight;
  }

  return {
    async getUsage(query) {
      let since: string;
      let until: string;
      let days: number;

      if (query.from !== undefined && query.to !== undefined) {
        if (!isValidUtcDay(query.from)) throw fieldInvalid("from", "起始日期不是合法的 UTC 日历日");
        if (!isValidUtcDay(query.to)) throw fieldInvalid("to", "结束日期不是合法的 UTC 日历日");
        if (query.from > query.to) throw fieldInvalid("from", "起始日期不能晚于结束日期");
        days = diffUtcDays(query.from, query.to) + 1;
        if (days > 90) throw fieldInvalid("to", "查询跨度不能超过 90 天");
        since = query.from;
        until = query.to;
      } else {
        days = query.days ?? 7;
        until = utcDayOf(ctx.now());
        since = addUtcDays(until, -(days - 1));
      }

      const appSlug =
        query.appSlug === undefined
          ? undefined
          : (normalizeAppSlug(query.appSlug) ?? query.appSlug.toLowerCase());
      const capability =
        query.capability === undefined
          ? undefined
          : (normalizeCapability(query.capability) ?? query.capability.toLowerCase());

      const aggregated = await usageRepo.aggregateUsage(db, {
        since,
        until,
        appSlug,
        capability,
      });
      return {
        since,
        until,
        days,
        summary: aggregated.summary,
        byAppDay: aggregated.byAppDay,
      };
    },

    async listUsageRecords(query) {
      const limit = query.limit ?? 50;
      const appSlug =
        query.appSlug === undefined
          ? undefined
          : (normalizeAppSlug(query.appSlug) ?? query.appSlug.toLowerCase());
      const capability =
        query.capability === undefined
          ? undefined
          : (normalizeCapability(query.capability) ?? query.capability.toLowerCase());

      const fetched = await usageRepo.listRecords(db, {
        beforeId: query.beforeId,
        limit: limit + 1,
        appSlug,
        capability,
        outcome: query.outcome,
      });
      const hasMore = fetched.length > limit;
      const page = hasMore ? fetched.slice(0, limit) : fetched;
      const last = page.at(-1);
      return {
        records: page.map(toUsageRecordShape),
        nextBeforeId: hasMore && last !== undefined ? last.id : null,
        hasMore,
      };
    },

    startSweeper() {
      if (stopping) return;
      scheduleNext();
    },

    runSweep,

    async whenIdle() {
      while (running) {
        const flight = inFlight;
        if (flight === undefined) return;
        await flight;
      }
    },

    async shutdown() {
      stopping = true;
      clearTimer();
      const flight = inFlight;
      if (flight === undefined) return;
      await new Promise<void>((resolve) => {
        let waitHandle: TimerHandle | undefined;
        const done = (): void => {
          if (waitHandle !== undefined) {
            timers.clear(waitHandle);
            waitHandle = undefined;
          }
          resolve();
        };
        waitHandle = timers.set(done, tuning.shutdownWaitMs);
        void flight.then(done, done);
      });
    },
  };
}
