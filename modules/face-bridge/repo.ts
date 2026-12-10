import type { Executor } from "@nexus/db";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import {
  faceBridgeNonces,
  faceBridgeOutbox,
  faceBridgeTickets,
  type NewTicketRow,
  type OutboxRow,
  type TicketRow,
} from "./schema.ts";
import type { OutboxKind } from "./shared-types.ts";

/**
 * 跨面协同桥唯一 SQL 仓储（铁律 4；2026-12-10 T-0117，设计 2B §2、§3.2、§4.1、§4.2）。
 */

export interface EnqueueOutboxInput {
  targetNode: string;
  kind: OutboxKind;
  dedupeKey: string;
  payload: Record<string, unknown>;
  now: Date;
}

export interface FaceBridgeRepo {
  /** 验签通过后原子登记 Nonce；已存在（回放）回 false。 */
  tryInsertNonce(ex: Executor, nodeId: string, nonce: string, expiresAt: Date): Promise<boolean>;
  pruneExpiredNonces(ex: Executor, now: Date): Promise<number>;

  countActiveTickets(ex: Executor, now: Date): Promise<number>;
  pruneExpiredTickets(ex: Executor, now: Date): Promise<number>;
  insertTicket(ex: Executor, row: NewTicketRow): Promise<void>;
  /** 单条 DELETE ... RETURNING 原子消费即焚（设计 2B §4.2）。 */
  consumeTicket(ex: Executor, ticketHash: string, now: Date): Promise<TicketRow | undefined>;

  /** 压入发件箱；同一 (target_node, dedupe_key) 尚处 pending 时自动合并为最新载荷快照。 */
  upsertPendingOutbox(ex: Executor, input: EnqueueOutboxInput): Promise<void>;
  listDueOutbox(ex: Executor, now: Date, limit: number): Promise<OutboxRow[]>;
  hasPendingOutbox(ex: Executor): Promise<boolean>;
  markOutboxDelivered(
    ex: Executor,
    rows: readonly Pick<OutboxRow, "id" | "payload">[],
    deliveredAt: Date,
  ): Promise<void>;
  markOutboxRetry(
    ex: Executor,
    ids: readonly number[],
    patch: { attempts: number; nextAttemptAt: Date; lastError: string },
  ): Promise<void>;
  markOutboxFailed(
    ex: Executor,
    ids: readonly number[],
    patch: { attempts: number; lastError: string },
  ): Promise<void>;
}

export function createFaceBridgeRepo(): FaceBridgeRepo {
  return {
    async tryInsertNonce(ex, nodeId, nonce, expiresAt) {
      const rows = await ex
        .insert(faceBridgeNonces)
        .values({ nodeId, nonce, expiresAt })
        .onConflictDoNothing({
          target: [faceBridgeNonces.nodeId, faceBridgeNonces.nonce],
        })
        .returning();
      return rows.length > 0;
    },

    async pruneExpiredNonces(ex, now) {
      const rows = await ex
        .delete(faceBridgeNonces)
        .where(lte(faceBridgeNonces.expiresAt, now))
        .returning();
      return rows.length;
    },

    async countActiveTickets(ex, now) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(faceBridgeTickets)
        .where(gt(faceBridgeTickets.expiresAt, now));
      return rows[0]?.count ?? 0;
    },

    async pruneExpiredTickets(ex, now) {
      const rows = await ex
        .delete(faceBridgeTickets)
        .where(lte(faceBridgeTickets.expiresAt, now))
        .returning();
      return rows.length;
    },

    async insertTicket(ex, row) {
      await ex.insert(faceBridgeTickets).values(row);
    },

    async consumeTicket(ex, ticketHash, now) {
      const rows = await ex
        .delete(faceBridgeTickets)
        .where(
          and(eq(faceBridgeTickets.ticketHash, ticketHash), gt(faceBridgeTickets.expiresAt, now)),
        )
        .returning();
      return rows[0];
    },

    async upsertPendingOutbox(ex, input) {
      await ex
        .insert(faceBridgeOutbox)
        .values({
          targetNode: input.targetNode,
          kind: input.kind,
          dedupeKey: input.dedupeKey,
          payload: input.payload,
          status: "pending",
          attempts: 0,
          nextAttemptAt: input.now,
          lastError: null,
          createdAt: input.now,
          deliveredAt: null,
        })
        .onConflictDoUpdate({
          target: [faceBridgeOutbox.targetNode, faceBridgeOutbox.dedupeKey],
          targetWhere: sql`${faceBridgeOutbox.status} = 'pending'`,
          set: {
            payload: input.payload,
            nextAttemptAt: input.now,
          },
        });
    },

    async listDueOutbox(ex, now, limit) {
      return ex
        .select()
        .from(faceBridgeOutbox)
        .where(
          and(eq(faceBridgeOutbox.status, "pending"), lte(faceBridgeOutbox.nextAttemptAt, now)),
        )
        .orderBy(asc(faceBridgeOutbox.nextAttemptAt), asc(faceBridgeOutbox.id))
        .limit(limit);
    },

    async hasPendingOutbox(ex) {
      const rows = await ex
        .select({ id: faceBridgeOutbox.id })
        .from(faceBridgeOutbox)
        .where(eq(faceBridgeOutbox.status, "pending"))
        .limit(1);
      return rows.length > 0;
    },

    async markOutboxDelivered(ex, rows, deliveredAt) {
      for (const row of rows) {
        // 乐观比对已投递载荷快照：若在途网络请求期间新事件经 ON CONFLICT 覆写了更新的 payload，保留 pending 由下一拍继续投递最新状态。
        await ex
          .update(faceBridgeOutbox)
          .set({ status: "delivered", deliveredAt, lastError: null })
          .where(
            and(
              eq(faceBridgeOutbox.id, row.id),
              sql`${faceBridgeOutbox.payload} = ${JSON.stringify(row.payload)}::jsonb`,
            ),
          );
      }
    },

    async markOutboxRetry(ex, ids, patch) {
      if (ids.length === 0) return;
      await ex
        .update(faceBridgeOutbox)
        .set({
          attempts: patch.attempts,
          nextAttemptAt: patch.nextAttemptAt,
          lastError: patch.lastError.slice(0, 500),
        })
        .where(inArray(faceBridgeOutbox.id, [...ids]));
    },

    async markOutboxFailed(ex, ids, patch) {
      if (ids.length === 0) return;
      await ex
        .update(faceBridgeOutbox)
        .set({
          status: "failed",
          attempts: patch.attempts,
          lastError: patch.lastError.slice(0, 500),
        })
        .where(inArray(faceBridgeOutbox.id, [...ids]));
    },
  };
}
