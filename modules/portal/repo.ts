import type { Executor, Tx } from "@nexus/db";
import { eq, inArray } from "drizzle-orm";
import { portalAppEntries, type NewPortalEntry, type PortalEntryRow } from "./schema.ts";

/**
 * 门户模块唯一写 SQL 的地方（铁律 4，2026-12-06 W2-P2-BE）。
 * 只碰本模块自己的 portal_app_entries 表，不跨模块直读其他模块的表（ADR 0006 决定 1）。
 */

export type { NewPortalEntry, PortalEntryRow };

export interface PortalRepo {
  findByProjectId(ex: Executor, projectId: string): Promise<PortalEntryRow | undefined>;
  findByEffectiveSubpath(
    ex: Executor,
    effectiveSubpath: string,
  ): Promise<PortalEntryRow | undefined>;
  listByProjectIds(ex: Executor, projectIds: readonly string[]): Promise<PortalEntryRow[]>;
  listAll(ex: Executor): Promise<PortalEntryRow[]>;
  upsert(tx: Tx, row: NewPortalEntry): Promise<PortalEntryRow>;
  deleteByProjectId(tx: Tx, projectId: string): Promise<boolean>;
}

export function createPortalRepo(): PortalRepo {
  return {
    async findByProjectId(ex, projectId) {
      const rows = await ex
        .select()
        .from(portalAppEntries)
        .where(eq(portalAppEntries.projectId, projectId));
      return rows[0];
    },
    async findByEffectiveSubpath(ex, effectiveSubpath) {
      const rows = await ex
        .select()
        .from(portalAppEntries)
        .where(eq(portalAppEntries.effectiveSubpath, effectiveSubpath));
      return rows[0];
    },
    async listByProjectIds(ex, projectIds) {
      if (projectIds.length === 0) return [];
      return ex
        .select()
        .from(portalAppEntries)
        .where(inArray(portalAppEntries.projectId, [...projectIds]));
    },
    async listAll(ex) {
      return ex.select().from(portalAppEntries);
    },
    async upsert(tx, row) {
      const rows = await tx
        .insert(portalAppEntries)
        .values(row)
        .onConflictDoUpdate({
          target: portalAppEntries.projectId,
          set: {
            entryMode: row.entryMode,
            subpath: row.subpath,
            effectiveSubpath: row.effectiveSubpath,
            externalUrl: row.externalUrl,
            icon: row.icon,
            description: row.description,
            category: row.category,
            published: row.published,
            sortOrder: row.sortOrder,
            updatedById: row.updatedById,
            updatedAt: row.updatedAt,
          },
        })
        .returning();
      const saved = rows[0];
      if (!saved) throw new Error("应用入口写进去了却读不回来");
      return saved;
    },
    async deleteByProjectId(tx, projectId) {
      // 无参 returning：避免两种事务类型的并集重载解析失败（参考 projects/repo.ts 先例）。
      const rows = await tx
        .delete(portalAppEntries)
        .where(eq(portalAppEntries.projectId, projectId))
        .returning();
      return rows.length > 0;
    },
  };
}
