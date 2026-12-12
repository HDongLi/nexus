import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { mcpGatewayTokens, type McpGatewayTokenRow, type NewMcpGatewayTokenRow } from "./schema.ts";

/**
 * 工程作用域 BYOA 网关令牌与 FOR UPDATE 原子分钟限频仓储（2026-12-11 T-0127，设计 §1.2、§2 & §5.1；铁律 4）。
 * 文件名严格匹配 /(repo|repo-[a-z0-9]+)\.ts$/。
 */

export interface GatewayTokenUsageUpdate {
  readonly minuteWindow: string;
  readonly minuteCount: number;
  readonly lastUsedAt: Date;
}

export interface McpGatewayTokensRepo {
  listByProject(ex: Executor, projectId: string): Promise<McpGatewayTokenRow[]>;
  findById(ex: Executor, id: string): Promise<McpGatewayTokenRow | undefined>;
  findByIdForUpdate(tx: Tx, id: string): Promise<McpGatewayTokenRow | undefined>;
  findByTokenHash(ex: Executor, tokenHash: string): Promise<McpGatewayTokenRow | undefined>;
  findByProjectAndNameLower(
    ex: Executor,
    projectId: string,
    nameLower: string,
  ): Promise<McpGatewayTokenRow | undefined>;
  insert(tx: Tx, row: NewMcpGatewayTokenRow): Promise<McpGatewayTokenRow>;
  delete(tx: Tx, id: string): Promise<boolean>;
  recordUsage(tx: Tx, id: string, usage: GatewayTokenUsageUpdate): Promise<void>;
}

export function createMcpGatewayTokensRepo(): McpGatewayTokensRepo {
  return {
    listByProject(ex, projectId) {
      return ex
        .select()
        .from(mcpGatewayTokens)
        .where(eq(mcpGatewayTokens.projectId, projectId))
        .orderBy(desc(mcpGatewayTokens.createdAt), asc(mcpGatewayTokens.id));
    },

    async findById(ex, id) {
      const rows = await ex.select().from(mcpGatewayTokens).where(eq(mcpGatewayTokens.id, id));
      return rows[0];
    },

    async findByIdForUpdate(tx, id) {
      const rows = await tx
        .select()
        .from(mcpGatewayTokens)
        .where(eq(mcpGatewayTokens.id, id))
        .for("update");
      return rows[0];
    },

    async findByTokenHash(ex, tokenHash) {
      const rows = await ex
        .select()
        .from(mcpGatewayTokens)
        .where(eq(mcpGatewayTokens.tokenHash, tokenHash));
      return rows[0];
    },

    async findByProjectAndNameLower(ex, projectId, nameLower) {
      const rows = await ex
        .select()
        .from(mcpGatewayTokens)
        .where(
          and(
            eq(mcpGatewayTokens.projectId, projectId),
            eq(sql`lower(${mcpGatewayTokens.name})`, nameLower),
          ),
        );
      return rows[0];
    },

    async insert(tx, row) {
      const rows = await tx.insert(mcpGatewayTokens).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("工程网关令牌插入后未能读回");
      return created;
    },

    async delete(tx, id) {
      const rows = await tx.delete(mcpGatewayTokens).where(eq(mcpGatewayTokens.id, id)).returning();
      return rows.length > 0;
    },

    async recordUsage(tx, id, usage) {
      await tx
        .update(mcpGatewayTokens)
        .set({
          minuteWindow: usage.minuteWindow,
          minuteCount: usage.minuteCount,
          lastUsedAt: usage.lastUsedAt,
        })
        .where(eq(mcpGatewayTokens.id, id));
    },
  };
}
