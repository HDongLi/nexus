import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, gte, lt, lte, sql, type SQL } from "drizzle-orm";
import { aiGatewayUsageRecords, type NewUsageRecordRow, type UsageRecordRow } from "./schema.ts";

/**
 * 用量账本 SQL（铁律 4：文件名 repo-usage.ts 在架构闸 REPO_FILES 白名单内，2026-12-06）。
 * 覆盖：单行插入、应用当日配额与今日调用统计、多日聚合查询、id 降序游标分页、分批过期删除。
 */

export interface AppTodayStats {
  calls: number;
  tokens: number;
}

export interface UsageAggregateFilter {
  since: string;
  until: string;
  appSlug?: string | undefined;
  capability?: string | undefined;
}

export interface UsageAggregateResult {
  summary: {
    totalCalls: number;
    errorCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    uncountedStreamCalls: number;
  };
  byAppDay: Array<{
    appSlug: string;
    day: string;
    calls: number;
    errorCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }>;
}

export interface UsageRecordsFilter {
  beforeId?: number | undefined;
  limit: number;
  appSlug?: string | undefined;
  capability?: string | undefined;
  outcome?: "ok" | "error" | undefined;
}

export interface AiGatewayUsageRepo {
  insertRecord(tx: Tx, row: NewUsageRecordRow): Promise<UsageRecordRow>;
  sumTokensForAppDay(ex: Executor, appSlug: string, usageDay: string): Promise<number>;
  todayStatsByApp(ex: Executor, usageDay: string): Promise<Map<string, AppTodayStats>>;
  aggregateUsage(ex: Executor, filter: UsageAggregateFilter): Promise<UsageAggregateResult>;
  listRecords(ex: Executor, filter: UsageRecordsFilter): Promise<UsageRecordRow[]>;
  deleteExpiredBatch(ex: Executor, cutoff: Date, batchSize: number): Promise<number>;
}

export function createAiGatewayUsageRepo(): AiGatewayUsageRepo {
  return {
    async insertRecord(tx, row) {
      const rows = await tx.insert(aiGatewayUsageRecords).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("用量账本插入后未能读回");
      return inserted;
    },

    async sumTokensForAppDay(ex, appSlug, usageDay) {
      const rows = await ex
        .select({
          total: sql<string>`coalesce(sum(${aiGatewayUsageRecords.totalTokens}), 0)::text`,
        })
        .from(aiGatewayUsageRecords)
        .where(
          and(
            eq(aiGatewayUsageRecords.appSlug, appSlug),
            eq(aiGatewayUsageRecords.usageDay, usageDay),
          ),
        );
      return Number(rows[0]?.total ?? 0);
    },

    async todayStatsByApp(ex, usageDay) {
      const rows = await ex
        .select({
          appSlug: aiGatewayUsageRecords.appSlug,
          calls: sql<string>`count(*)::text`,
          tokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.totalTokens}), 0)::text`,
        })
        .from(aiGatewayUsageRecords)
        .where(eq(aiGatewayUsageRecords.usageDay, usageDay))
        .groupBy(aiGatewayUsageRecords.appSlug);
      const map = new Map<string, AppTodayStats>();
      for (const row of rows) {
        map.set(row.appSlug, { calls: Number(row.calls), tokens: Number(row.tokens) });
      }
      return map;
    },

    async aggregateUsage(ex, filter) {
      const conditions: SQL[] = [
        gte(aiGatewayUsageRecords.usageDay, filter.since),
        lte(aiGatewayUsageRecords.usageDay, filter.until),
      ];
      if (filter.appSlug !== undefined) {
        conditions.push(eq(aiGatewayUsageRecords.appSlug, filter.appSlug));
      }
      if (filter.capability !== undefined) {
        conditions.push(eq(aiGatewayUsageRecords.capability, filter.capability));
      }
      const whereClause = and(...conditions);

      const summaryRows = await ex
        .select({
          totalCalls: sql<string>`count(*)::text`,
          errorCalls: sql<string>`coalesce(sum(case when ${aiGatewayUsageRecords.status} >= 400 then 1 else 0 end), 0)::text`,
          promptTokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.promptTokens}), 0)::text`,
          completionTokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.completionTokens}), 0)::text`,
          totalTokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.totalTokens}), 0)::text`,
          uncountedStreamCalls: sql<string>`coalesce(sum(case when ${aiGatewayUsageRecords.stream} = true and ${aiGatewayUsageRecords.usageSource} = 'unavailable' then 1 else 0 end), 0)::text`,
        })
        .from(aiGatewayUsageRecords)
        .where(whereClause);

      const groupedRows = await ex
        .select({
          appSlug: aiGatewayUsageRecords.appSlug,
          day: aiGatewayUsageRecords.usageDay,
          calls: sql<string>`count(*)::text`,
          errorCalls: sql<string>`coalesce(sum(case when ${aiGatewayUsageRecords.status} >= 400 then 1 else 0 end), 0)::text`,
          promptTokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.promptTokens}), 0)::text`,
          completionTokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.completionTokens}), 0)::text`,
          totalTokens: sql<string>`coalesce(sum(${aiGatewayUsageRecords.totalTokens}), 0)::text`,
        })
        .from(aiGatewayUsageRecords)
        .where(whereClause)
        .groupBy(aiGatewayUsageRecords.appSlug, aiGatewayUsageRecords.usageDay)
        .orderBy(asc(aiGatewayUsageRecords.appSlug), asc(aiGatewayUsageRecords.usageDay));

      const s = summaryRows[0];
      return {
        summary: {
          totalCalls: Number(s?.totalCalls ?? 0),
          errorCalls: Number(s?.errorCalls ?? 0),
          promptTokens: Number(s?.promptTokens ?? 0),
          completionTokens: Number(s?.completionTokens ?? 0),
          totalTokens: Number(s?.totalTokens ?? 0),
          uncountedStreamCalls: Number(s?.uncountedStreamCalls ?? 0),
        },
        byAppDay: groupedRows.map((r) => ({
          appSlug: r.appSlug,
          day: r.day,
          calls: Number(r.calls),
          errorCalls: Number(r.errorCalls),
          promptTokens: Number(r.promptTokens),
          completionTokens: Number(r.completionTokens),
          totalTokens: Number(r.totalTokens),
        })),
      };
    },

    listRecords(ex, filter) {
      const conditions: SQL[] = [];
      if (filter.beforeId !== undefined) {
        conditions.push(lt(aiGatewayUsageRecords.id, filter.beforeId));
      }
      if (filter.appSlug !== undefined) {
        conditions.push(eq(aiGatewayUsageRecords.appSlug, filter.appSlug));
      }
      if (filter.capability !== undefined) {
        conditions.push(eq(aiGatewayUsageRecords.capability, filter.capability));
      }
      if (filter.outcome === "ok") {
        conditions.push(
          and(gte(aiGatewayUsageRecords.status, 200), lt(aiGatewayUsageRecords.status, 400))!,
        );
      } else if (filter.outcome === "error") {
        conditions.push(gte(aiGatewayUsageRecords.status, 400));
      }
      const query = ex.select().from(aiGatewayUsageRecords);
      return (conditions.length > 0 ? query.where(and(...conditions)) : query)
        .orderBy(desc(aiGatewayUsageRecords.id))
        .limit(filter.limit);
    },

    async deleteExpiredBatch(ex, cutoff, batchSize) {
      const result = await ex.execute<{ deleted: number }>(
        sql`with doomed as (
          select id from ai_gateway_usage_records
          where occurred_at < ${cutoff}
          order by id asc
          limit ${batchSize}
        )
        delete from ai_gateway_usage_records
        where id in (select id from doomed)
        returning id`,
      );
      return result.rows.length;
    },
  };
}
