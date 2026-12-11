import type { Executor } from "@nexus/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  cyberneticsApprovals,
  type CyberneticsApprovalRow,
  type NewCyberneticsApprovalRow,
} from "./schema.ts";
import type { CyberneticsApprovalStatus } from "./schemas.ts";

/**
 * 控制芯核待确认单与两阶段原子 CAS（pending → executing → approved / pending）SQL 仓储
 * （铁律 4；2026-12-10 T-0121，设计 3B §3、§4.3）。
 */

export interface CyberneticsApprovalsRepo {
  findApprovalById(ex: Executor, approvalId: string): Promise<CyberneticsApprovalRow | undefined>;
  findInFlightGatewayApproval(
    ex: Executor,
    targetNode: string,
    capability: string,
  ): Promise<CyberneticsApprovalRow | undefined>;
  findInFlightCaseApproval(
    ex: Executor,
    caseKey: string,
  ): Promise<CyberneticsApprovalRow | undefined>;
  listApprovals(
    ex: Executor,
    filter: { status?: CyberneticsApprovalStatus | undefined; limit: number },
  ): Promise<CyberneticsApprovalRow[]>;
  countInFlightApprovals(ex: Executor): Promise<number>;
  insertApproval(ex: Executor, row: NewCyberneticsApprovalRow): Promise<CyberneticsApprovalRow>;
  /** 无异常冲突插入：命中部分唯一索引时返回 undefined 且不中止外层 PostgreSQL 事务（防 25P02）。 */
  insertApprovalIfNoConflict(
    ex: Executor,
    row: NewCyberneticsApprovalRow,
  ): Promise<CyberneticsApprovalRow | undefined>;

  /** 阶段 1：原子抢占锁 pending → executing，并发第二次请求返回 undefined（409）。 */
  claimApprovalForExecution(
    ex: Executor,
    approvalId: string,
    actorId: string,
    now: Date,
  ): Promise<CyberneticsApprovalRow | undefined>;

  /** 阶段 3（成功）：executing → approved，记录真实操作人与生效结果。 */
  markApprovalApproved(
    ex: Executor,
    approvalId: string,
    patch: {
      actorId: string;
      decisionNote: string | null;
      appliedResult: Record<string, unknown>;
      now: Date;
    },
  ): Promise<CyberneticsApprovalRow | undefined>;

  /** 阶段 3（远端失败安全退回）：executing → pending，递增 fail_count 并记脱敏 last_error。 */
  revertApprovalToPending(
    ex: Executor,
    approvalId: string,
    patch: { lastError: string; now: Date },
  ): Promise<CyberneticsApprovalRow | undefined>;

  /** 驳回：原子 CAS pending → rejected。 */
  rejectPendingApproval(
    ex: Executor,
    approvalId: string,
    patch: { actorId: string; decisionNote: string | null; now: Date },
  ): Promise<CyberneticsApprovalRow | undefined>;
}

export function createCyberneticsApprovalsRepo(): CyberneticsApprovalsRepo {
  return {
    async findApprovalById(ex, approvalId) {
      const rows = await ex
        .select()
        .from(cyberneticsApprovals)
        .where(eq(cyberneticsApprovals.id, approvalId))
        .limit(1);
      return rows[0];
    },

    async findInFlightGatewayApproval(ex, targetNode, capability) {
      const rows = await ex
        .select()
        .from(cyberneticsApprovals)
        .where(
          and(
            eq(cyberneticsApprovals.actionKind, "upsert_ai_gateway_route"),
            eq(cyberneticsApprovals.targetNode, targetNode),
            eq(cyberneticsApprovals.capability, capability),
            inArray(cyberneticsApprovals.status, ["pending", "executing"]),
          ),
        )
        .limit(1);
      return rows[0];
    },

    async findInFlightCaseApproval(ex, caseKey) {
      const rows = await ex
        .select()
        .from(cyberneticsApprovals)
        .where(
          and(
            eq(cyberneticsApprovals.caseKey, caseKey),
            inArray(cyberneticsApprovals.status, ["pending", "executing"]),
          ),
        )
        .limit(1);
      return rows[0];
    },

    async listApprovals(ex, filter) {
      const query = ex.select().from(cyberneticsApprovals);
      const filtered =
        filter.status !== undefined
          ? query.where(eq(cyberneticsApprovals.status, filter.status))
          : query;
      return filtered
        .orderBy(desc(cyberneticsApprovals.createdAt), desc(cyberneticsApprovals.id))
        .limit(filter.limit);
    },

    async countInFlightApprovals(ex) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(cyberneticsApprovals)
        .where(inArray(cyberneticsApprovals.status, ["pending", "executing"]));
      return rows[0]?.count ?? 0;
    },

    async insertApproval(ex, row) {
      const rows = await ex.insert(cyberneticsApprovals).values(row).returning();
      return rows[0]!;
    },

    async insertApprovalIfNoConflict(ex, row) {
      const rows = await ex
        .insert(cyberneticsApprovals)
        .values(row)
        .onConflictDoNothing()
        .returning();
      return rows[0];
    },

    async claimApprovalForExecution(ex, approvalId, actorId, now) {
      const rows = await ex
        .update(cyberneticsApprovals)
        .set({
          status: "executing",
          actorId,
          executingAt: now,
          updatedAt: now,
        })
        .where(
          and(eq(cyberneticsApprovals.id, approvalId), eq(cyberneticsApprovals.status, "pending")),
        )
        .returning();
      return rows[0];
    },

    async markApprovalApproved(ex, approvalId, patch) {
      const rows = await ex
        .update(cyberneticsApprovals)
        .set({
          status: "approved",
          actorId: patch.actorId,
          decisionNote: patch.decisionNote,
          appliedResult: patch.appliedResult,
          lastError: null,
          decidedAt: patch.now,
          updatedAt: patch.now,
        })
        .where(
          and(
            eq(cyberneticsApprovals.id, approvalId),
            eq(cyberneticsApprovals.status, "executing"),
          ),
        )
        .returning();
      return rows[0];
    },

    async revertApprovalToPending(ex, approvalId, patch) {
      const rows = await ex
        .update(cyberneticsApprovals)
        .set({
          status: "pending",
          failCount: sql`${cyberneticsApprovals.failCount} + 1`,
          lastError: patch.lastError.slice(0, 500),
          executingAt: null,
          updatedAt: patch.now,
        })
        .where(
          and(
            eq(cyberneticsApprovals.id, approvalId),
            eq(cyberneticsApprovals.status, "executing"),
          ),
        )
        .returning();
      return rows[0];
    },

    async rejectPendingApproval(ex, approvalId, patch) {
      const rows = await ex
        .update(cyberneticsApprovals)
        .set({
          status: "rejected",
          actorId: patch.actorId,
          decisionNote: patch.decisionNote,
          decidedAt: patch.now,
          updatedAt: patch.now,
        })
        .where(
          and(eq(cyberneticsApprovals.id, approvalId), eq(cyberneticsApprovals.status, "pending")),
        )
        .returning();
      return rows[0];
    },
  };
}
