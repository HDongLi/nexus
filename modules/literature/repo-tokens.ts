import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  literatureSourceTokens,
  type LiteratureSourceTokenRow,
  type NewLiteratureSourceTokenRow,
} from "./schema.ts";

/**
 * 外部事件源 nx_lit_ Bearer 令牌与两级限频 SQL 仓储（2026-12-10 T-0120，铁律 4、设计 3A §4.1）。
 */

export interface LiteratureTokenPatch {
  name?: string | undefined;
  defaultProjectId?: string | null | undefined;
  rateLimitPerMinute?: number | null | undefined;
  dailyLimit?: number | null | undefined;
}

export interface LiteratureTokenUsageUpdate {
  minuteWindow: string;
  minuteCount: number;
  dailyWindow: string;
  dailyCount: number;
  lastUsedAt: Date;
}

export interface LiteratureTokensRepo {
  list(ex: Executor, source?: string): Promise<LiteratureSourceTokenRow[]>;
  findById(ex: Executor, id: string): Promise<LiteratureSourceTokenRow | undefined>;
  findByIdForUpdate(tx: Tx, id: string): Promise<LiteratureSourceTokenRow | undefined>;
  findByTokenHash(ex: Executor, tokenHash: string): Promise<LiteratureSourceTokenRow | undefined>;
  findBySourceAndNameLower(
    ex: Executor,
    source: string,
    nameLower: string,
  ): Promise<LiteratureSourceTokenRow | undefined>;
  insert(tx: Tx, row: NewLiteratureSourceTokenRow): Promise<LiteratureSourceTokenRow>;
  update(
    tx: Tx,
    id: string,
    patch: LiteratureTokenPatch,
    updatedAt: Date,
  ): Promise<LiteratureSourceTokenRow | undefined>;
  rotate(
    tx: Tx,
    id: string,
    tokenHash: string,
    tokenPrefix: string,
    updatedAt: Date,
  ): Promise<LiteratureSourceTokenRow | undefined>;
  delete(tx: Tx, id: string): Promise<boolean>;
  recordUsage(tx: Tx, id: string, usage: LiteratureTokenUsageUpdate): Promise<void>;
  refundDailyCount(ex: Executor, id: string, dailyWindow: string): Promise<void>;
}

export function createLiteratureTokensRepo(): LiteratureTokensRepo {
  return {
    list(ex, source) {
      const base = ex.select().from(literatureSourceTokens);
      const filtered =
        source === undefined ? base : base.where(eq(literatureSourceTokens.source, source));
      return filtered.orderBy(
        desc(literatureSourceTokens.createdAt),
        asc(literatureSourceTokens.id),
      );
    },

    async findById(ex, id) {
      const rows = await ex
        .select()
        .from(literatureSourceTokens)
        .where(eq(literatureSourceTokens.id, id));
      return rows[0];
    },

    async findByIdForUpdate(tx, id) {
      const rows = await tx
        .select()
        .from(literatureSourceTokens)
        .where(eq(literatureSourceTokens.id, id))
        .for("update");
      return rows[0];
    },

    async findByTokenHash(ex, tokenHash) {
      const rows = await ex
        .select()
        .from(literatureSourceTokens)
        .where(eq(literatureSourceTokens.tokenHash, tokenHash));
      return rows[0];
    },

    async findBySourceAndNameLower(ex, source, nameLower) {
      const rows = await ex
        .select()
        .from(literatureSourceTokens)
        .where(
          and(
            eq(literatureSourceTokens.source, source),
            eq(sql`lower(${literatureSourceTokens.name})`, nameLower),
          ),
        );
      return rows[0];
    },

    async insert(tx, row) {
      const rows = await tx.insert(literatureSourceTokens).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("literature_source_tokens 插入后未读回记录");
      return created;
    },

    async update(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(literatureSourceTokens)
        .set({
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.defaultProjectId === undefined
            ? {}
            : { defaultProjectId: patch.defaultProjectId }),
          ...(patch.rateLimitPerMinute === undefined
            ? {}
            : { rateLimitPerMinute: patch.rateLimitPerMinute }),
          ...(patch.dailyLimit === undefined ? {} : { dailyLimit: patch.dailyLimit }),
          updatedAt,
        })
        .where(eq(literatureSourceTokens.id, id))
        .returning();
      return rows[0];
    },

    async rotate(tx, id, tokenHash, tokenPrefix, updatedAt) {
      const rows = await tx
        .update(literatureSourceTokens)
        .set({ tokenHash, tokenPrefix, updatedAt })
        .where(eq(literatureSourceTokens.id, id))
        .returning();
      return rows[0];
    },

    async delete(tx, id) {
      const rows = await tx
        .delete(literatureSourceTokens)
        .where(eq(literatureSourceTokens.id, id))
        .returning();
      return rows.length > 0;
    },

    async recordUsage(tx, id, usage) {
      await tx
        .update(literatureSourceTokens)
        .set({
          minuteWindow: usage.minuteWindow,
          minuteCount: usage.minuteCount,
          dailyWindow: usage.dailyWindow,
          dailyCount: usage.dailyCount,
          lastUsedAt: usage.lastUsedAt,
        })
        .where(eq(literatureSourceTokens.id, id));
    },

    async refundDailyCount(ex, id, dailyWindow) {
      await ex
        .update(literatureSourceTokens)
        .set({
          dailyCount: sql`greatest(0, ${literatureSourceTokens.dailyCount} - 1)`,
        })
        .where(
          and(
            eq(literatureSourceTokens.id, id),
            eq(literatureSourceTokens.dailyWindow, dailyWindow),
          ),
        );
    },
  };
}
