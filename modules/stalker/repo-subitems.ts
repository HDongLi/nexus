import type { Executor, Tx } from "@nexus/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { stalkerItems, type StalkerItemRow } from "./schema.ts";

/**
 * 在途父子嵌套事务树的仓储拆分（2026-12-12 T-0135，设计 §3.3，铁律 4 与 8）。
 * 父单行锁、子单计数与子单清单；子单写入仍走 repo.ts 的 insertItem / updateItem。
 */

export interface StalkerSubitemMethods {
  /** 同事务内锁读一行（FOR UPDATE）：串行化同一父单的并发派生与子单收口唤醒。 */
  lockItemForUpdate(tx: Tx, id: string): Promise<StalkerItemRow | undefined>;
  countOpenChildren(ex: Executor, parentItemId: string): Promise<number>;
  countChildren(ex: Executor, parentItemId: string): Promise<number>;
  listChildren(ex: Executor, parentItemId: string): Promise<StalkerItemRow[]>;
}

export function createStalkerSubitemMethods(): StalkerSubitemMethods {
  return {
    async lockItemForUpdate(tx, id) {
      const rows = await tx
        .select()
        .from(stalkerItems)
        .where(eq(stalkerItems.id, id))
        .for("update");
      return rows[0];
    },

    async countOpenChildren(ex, parentItemId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(stalkerItems)
        .where(
          and(
            eq(stalkerItems.parentItemId, parentItemId),
            eq(stalkerItems.sourceKind, "subitem"),
            eq(stalkerItems.isTerminal, false),
          ),
        );
      return rows[0]?.count ?? 0;
    },

    async countChildren(ex, parentItemId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(stalkerItems)
        .where(
          and(eq(stalkerItems.parentItemId, parentItemId), eq(stalkerItems.sourceKind, "subitem")),
        );
      return rows[0]?.count ?? 0;
    },

    listChildren(ex, parentItemId) {
      return ex
        .select()
        .from(stalkerItems)
        .where(
          and(eq(stalkerItems.parentItemId, parentItemId), eq(stalkerItems.sourceKind, "subitem")),
        )
        .orderBy(asc(stalkerItems.createdAt), asc(stalkerItems.id));
    },
  };
}
