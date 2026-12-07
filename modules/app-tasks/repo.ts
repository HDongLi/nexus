import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { appTaskTokens, type AppTaskTokenRow, type NewAppTaskTokenRow } from "./schema.ts";

/**
 * 托管应用任务投递令牌的全部 SQL（铁律 4：SQL 仅存于 repo.ts 与 schema.ts，2026-12-07）。
 */

export interface AppTaskTokenPatch {
  name?: string;
  rateLimitPerMinute?: number | null;
  dailyLimit?: number | null;
}

export interface TokenUsageUpdate {
  minuteWindow: string;
  minuteCount: number;
  dailyWindow: string;
  dailyCount: number;
  lastUsedAt: Date;
}

export interface AppTasksRepo {
  list(ex: Executor, projectId?: string): Promise<AppTaskTokenRow[]>;
  findById(ex: Executor, id: string): Promise<AppTaskTokenRow | undefined>;
  findByIdForUpdate(tx: Tx, id: string): Promise<AppTaskTokenRow | undefined>;
  findByTokenHash(ex: Executor, tokenHash: string): Promise<AppTaskTokenRow | undefined>;
  findByProjectAndNameLower(
    ex: Executor,
    projectId: string,
    nameLower: string,
  ): Promise<AppTaskTokenRow | undefined>;
  insert(tx: Tx, row: NewAppTaskTokenRow): Promise<AppTaskTokenRow>;
  update(
    tx: Tx,
    id: string,
    patch: AppTaskTokenPatch,
    updatedAt: Date,
  ): Promise<AppTaskTokenRow | undefined>;
  rotate(
    tx: Tx,
    id: string,
    tokenHash: string,
    tokenPrefix: string,
    updatedAt: Date,
  ): Promise<AppTaskTokenRow | undefined>;
  delete(tx: Tx, id: string): Promise<boolean>;
  recordUsage(tx: Tx, id: string, usage: TokenUsageUpdate): Promise<void>;
  refundDailyCount(ex: Executor, id: string, dailyWindow: string): Promise<void>;
}

export function createAppTasksRepo(): AppTasksRepo {
  return {
    list(ex, projectId) {
      const base = ex.select().from(appTaskTokens);
      const filtered =
        projectId === undefined ? base : base.where(eq(appTaskTokens.projectId, projectId));
      return filtered.orderBy(desc(appTaskTokens.createdAt), asc(appTaskTokens.id));
    },

    async findById(ex, id) {
      const rows = await ex.select().from(appTaskTokens).where(eq(appTaskTokens.id, id));
      return rows[0];
    },

    async findByIdForUpdate(tx, id) {
      const rows = await tx
        .select()
        .from(appTaskTokens)
        .where(eq(appTaskTokens.id, id))
        .for("update");
      return rows[0];
    },

    async findByTokenHash(ex, tokenHash) {
      const rows = await ex
        .select()
        .from(appTaskTokens)
        .where(eq(appTaskTokens.tokenHash, tokenHash));
      return rows[0];
    },

    async findByProjectAndNameLower(ex, projectId, nameLower) {
      const rows = await ex
        .select()
        .from(appTaskTokens)
        .where(
          and(
            eq(appTaskTokens.projectId, projectId),
            eq(sql`lower(${appTaskTokens.name})`, nameLower),
          ),
        );
      return rows[0];
    },

    async insert(tx, row) {
      const rows = await tx.insert(appTaskTokens).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("应用投递令牌插入后未能读回");
      return created;
    },

    async update(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(appTaskTokens)
        .set({
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.rateLimitPerMinute === undefined
            ? {}
            : { rateLimitPerMinute: patch.rateLimitPerMinute }),
          ...(patch.dailyLimit === undefined ? {} : { dailyLimit: patch.dailyLimit }),
          updatedAt,
        })
        .where(eq(appTaskTokens.id, id))
        .returning();
      return rows[0];
    },

    async rotate(tx, id, tokenHash, tokenPrefix, updatedAt) {
      const rows = await tx
        .update(appTaskTokens)
        .set({ tokenHash, tokenPrefix, updatedAt })
        .where(eq(appTaskTokens.id, id))
        .returning();
      return rows[0];
    },

    async delete(tx, id) {
      const rows = await tx.delete(appTaskTokens).where(eq(appTaskTokens.id, id)).returning();
      return rows.length > 0;
    },

    async recordUsage(tx, id, usage) {
      await tx
        .update(appTaskTokens)
        .set({
          minuteWindow: usage.minuteWindow,
          minuteCount: usage.minuteCount,
          dailyWindow: usage.dailyWindow,
          dailyCount: usage.dailyCount,
          lastUsedAt: usage.lastUsedAt,
        })
        .where(eq(appTaskTokens.id, id));
    },

    async refundDailyCount(ex, id, dailyWindow) {
      await ex
        .update(appTaskTokens)
        .set({
          dailyCount: sql`greatest(0, ${appTaskTokens.dailyCount} - 1)`,
        })
        .where(and(eq(appTaskTokens.id, id), eq(appTaskTokens.dailyWindow, dailyWindow)));
    },
  };
}
