import type { Executor, Tx } from "@nexus/db";
import type { StalkerMatrixState } from "@nexus/stalker";
import { and, asc, desc, eq, ne, or, sql } from "drizzle-orm";
import { createStalkerQueryMethods, type StalkerQueryMethods } from "./repo-queries.ts";
import { createStalkerSubitemMethods, type StalkerSubitemMethods } from "./repo-subitems.ts";
import {
  stalkerCursors,
  stalkerItems,
  stalkerSteps,
  type NewStalkerItemRow,
  type NewStalkerStepRow,
  type StalkerItemRow,
  type StalkerStepRow,
} from "./schema.ts";

/**
 * 在途任务球权计分牌主仓储（2026-12-10 T-0120，铁律 4：SQL 仅存于 repo.ts、repo-*.ts 与 schema.ts）。
 * 承载游标断点、实体关联查找、五元组步进写入与死线违约原子 CAS 更新。
 */

export interface StalkerItemPatch {
  title?: string;
  projectId?: string | null;
  feedbackItemId?: string | null;
  taskId?: string | null;
  sandboxId?: string | null;
  sessionId?: string | null;
  sandboxTaskTag?: string | null;
  submitterId?: string | null;
  hostNode?: string | null;
  matrixState?: string;
  status?: string;
  resolution?: string | null;
  ballKind?: string;
  ballTargetId?: string | null;
  ballLabel?: string;
  expectedNext?: StalkerMatrixState[];
  queryStreak?: number;
  hopCount?: number;
  maxHops?: number;
  deadlineAt?: Date | null;
  breachedAt?: Date | null;
  isTerminal?: boolean;
  executionStage?: string;
  hasPledged?: boolean;
  breachKind?: string | null;
  lastEventId?: number | null;
  updatedAt: Date;
}

function escapeLike(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export interface StalkerRepo extends StalkerQueryMethods, StalkerSubitemMethods {
  getCursor(ex: Executor, consumer: string): Promise<number>;
  upsertCursor(tx: Tx, consumer: string, lastEventId: number, updatedAt: Date): Promise<void>;
  findById(ex: Executor, id: string): Promise<StalkerItemRow | undefined>;
  findByCorrelationKey(ex: Executor, correlationKey: string): Promise<StalkerItemRow | undefined>;
  findActiveByCorrelationBase(ex: Executor, baseKey: string): Promise<StalkerItemRow | undefined>;
  findLatestByCorrelationBase(ex: Executor, baseKey: string): Promise<StalkerItemRow | undefined>;
  countByCorrelationBase(ex: Executor, baseKey: string): Promise<number>;
  findActiveByFeedbackId(ex: Executor, feedbackItemId: string): Promise<StalkerItemRow | undefined>;
  findLatestByFeedbackId(ex: Executor, feedbackItemId: string): Promise<StalkerItemRow | undefined>;
  countByFeedbackId(ex: Executor, feedbackItemId: string): Promise<number>;
  findActiveByTaskId(ex: Executor, taskId: string): Promise<StalkerItemRow | undefined>;
  findActiveBySandboxId(ex: Executor, sandboxId: string): Promise<StalkerItemRow | undefined>;
  findActiveBySessionId(ex: Executor, sessionId: string): Promise<StalkerItemRow | undefined>;
  findActiveByProjectAndTag(
    ex: Executor,
    projectId: string,
    sandboxTaskTag: string,
  ): Promise<StalkerItemRow | undefined>;
  findActiveKumaByProject(ex: Executor, projectId: string): Promise<StalkerItemRow[]>;
  findDueForOverdueScan(ex: Executor, now: Date, limit: number): Promise<StalkerItemRow[]>;
  findStepByIdempotencyKey(
    ex: Executor,
    idempotencyKey: string,
  ): Promise<StalkerStepRow | undefined>;
  insertItem(tx: Tx, row: NewStalkerItemRow): Promise<StalkerItemRow>;
  updateItem(tx: Tx, id: string, patch: StalkerItemPatch): Promise<StalkerItemRow | undefined>;
  casExpireItem(
    tx: Tx,
    id: string,
    expectedMatrixState: string,
    patch: {
      ballKind: string;
      ballTargetId: string | null;
      ballLabel: string;
      expectedNext: StalkerMatrixState[];
      breachedAt: Date;
      breachKind: string;
      updatedAt: Date;
    },
  ): Promise<StalkerItemRow | undefined>;
  insertStep(tx: Tx, row: NewStalkerStepRow): Promise<StalkerStepRow>;
}

export function createStalkerRepo(): StalkerRepo {
  const queries = createStalkerQueryMethods();
  const subitems = createStalkerSubitemMethods();

  // 2026-12-12 T-0135：子单键是 `<父键>:sub:<哈希>`，父键若是 `<base>:r1` 会被 `<base>:r%` 误吞，
  // 退回重开的周期链查找要把派生子单排除在外，否则下一周期会挂到子单名下。
  const baseCycleWhere = (baseKey: string) =>
    and(
      ne(stalkerItems.sourceKind, "subitem"),
      or(
        eq(stalkerItems.correlationKey, baseKey),
        sql`${stalkerItems.correlationKey} like ${`${escapeLike(baseKey)}:r%`} escape '\\'`,
      ),
    );

  return {
    ...queries,
    ...subitems,

    async getCursor(ex, consumer) {
      const rows = await ex
        .select()
        .from(stalkerCursors)
        .where(eq(stalkerCursors.consumer, consumer));
      return rows[0]?.lastEventId ?? 0;
    },

    async upsertCursor(tx, consumer, lastEventId, updatedAt) {
      await tx
        .insert(stalkerCursors)
        .values({ consumer, lastEventId, updatedAt })
        .onConflictDoUpdate({
          target: stalkerCursors.consumer,
          set: {
            lastEventId: sql`greatest(${stalkerCursors.lastEventId}, ${lastEventId})`,
            updatedAt,
          },
        });
    },

    async findById(ex, id) {
      const rows = await ex.select().from(stalkerItems).where(eq(stalkerItems.id, id));
      return rows[0];
    },

    async findByCorrelationKey(ex, correlationKey) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(eq(stalkerItems.correlationKey, correlationKey));
      return rows[0];
    },

    async findActiveByCorrelationBase(ex, baseKey) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(and(eq(stalkerItems.isTerminal, false), baseCycleWhere(baseKey)))
        .orderBy(desc(stalkerItems.createdAt), desc(stalkerItems.id))
        .limit(1);
      return rows[0];
    },

    async findLatestByCorrelationBase(ex, baseKey) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(baseCycleWhere(baseKey))
        .orderBy(desc(stalkerItems.createdAt), desc(stalkerItems.id))
        .limit(1);
      return rows[0];
    },

    async countByCorrelationBase(ex, baseKey) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(stalkerItems)
        .where(baseCycleWhere(baseKey));
      return rows[0]?.count ?? 0;
    },

    async findActiveByFeedbackId(ex, feedbackItemId) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(
          and(eq(stalkerItems.feedbackItemId, feedbackItemId), eq(stalkerItems.isTerminal, false)),
        )
        .orderBy(desc(stalkerItems.createdAt))
        .limit(1);
      return rows[0];
    },

    async findLatestByFeedbackId(ex, feedbackItemId) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(eq(stalkerItems.feedbackItemId, feedbackItemId))
        .orderBy(desc(stalkerItems.createdAt))
        .limit(1);
      return rows[0];
    },

    async countByFeedbackId(ex, feedbackItemId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(stalkerItems)
        .where(eq(stalkerItems.feedbackItemId, feedbackItemId));
      return rows[0]?.count ?? 0;
    },

    async findActiveByTaskId(ex, taskId) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(and(eq(stalkerItems.taskId, taskId), eq(stalkerItems.isTerminal, false)))
        .orderBy(desc(stalkerItems.createdAt))
        .limit(1);
      return rows[0];
    },

    async findActiveBySandboxId(ex, sandboxId) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(and(eq(stalkerItems.sandboxId, sandboxId), eq(stalkerItems.isTerminal, false)))
        .orderBy(desc(stalkerItems.createdAt))
        .limit(1);
      return rows[0];
    },

    async findActiveBySessionId(ex, sessionId) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(and(eq(stalkerItems.sessionId, sessionId), eq(stalkerItems.isTerminal, false)))
        .orderBy(desc(stalkerItems.createdAt))
        .limit(1);
      return rows[0];
    },

    async findActiveByProjectAndTag(ex, projectId, sandboxTaskTag) {
      const rows = await ex
        .select()
        .from(stalkerItems)
        .where(
          and(
            eq(stalkerItems.projectId, projectId),
            eq(stalkerItems.sandboxTaskTag, sandboxTaskTag),
            eq(stalkerItems.isTerminal, false),
          ),
        )
        .orderBy(desc(stalkerItems.createdAt))
        .limit(1);
      return rows[0];
    },

    findActiveKumaByProject(ex, projectId) {
      return ex
        .select()
        .from(stalkerItems)
        .where(
          and(
            eq(stalkerItems.projectId, projectId),
            eq(stalkerItems.sourceKind, "kuma_outage"),
            eq(stalkerItems.isTerminal, false),
          ),
        )
        .orderBy(asc(stalkerItems.createdAt));
    },

    findDueForOverdueScan(ex, now, limit) {
      return ex
        .select()
        .from(stalkerItems)
        .where(
          and(
            eq(stalkerItems.isTerminal, false),
            ne(stalkerItems.matrixState, "expired"),
            sql`${stalkerItems.deadlineAt} is not null and ${stalkerItems.deadlineAt} <= ${now}`,
          ),
        )
        .orderBy(asc(stalkerItems.deadlineAt), asc(stalkerItems.id))
        .limit(limit);
    },

    async findStepByIdempotencyKey(ex, idempotencyKey) {
      const rows = await ex
        .select()
        .from(stalkerSteps)
        .where(eq(stalkerSteps.idempotencyKey, idempotencyKey));
      return rows[0];
    },

    async insertItem(tx, row) {
      const rows = await tx.insert(stalkerItems).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("stalker_items 插入后未读回记录");
      return created;
    },

    async updateItem(tx, id, patch) {
      const rows = await tx
        .update(stalkerItems)
        .set(patch)
        .where(eq(stalkerItems.id, id))
        .returning();
      return rows[0];
    },

    async casExpireItem(tx, id, expectedMatrixState, patch) {
      const rows = await tx
        .update(stalkerItems)
        .set({
          matrixState: "expired",
          status: "expired",
          ballKind: patch.ballKind,
          ballTargetId: patch.ballTargetId,
          ballLabel: patch.ballLabel,
          expectedNext: patch.expectedNext,
          breachedAt: sql`coalesce(${stalkerItems.breachedAt}, ${patch.breachedAt})`,
          breachKind: sql`coalesce(${stalkerItems.breachKind}, ${patch.breachKind})`,
          updatedAt: patch.updatedAt,
        })
        .where(
          and(
            eq(stalkerItems.id, id),
            eq(stalkerItems.isTerminal, false),
            eq(stalkerItems.matrixState, expectedMatrixState),
          ),
        )
        .returning();
      return rows[0];
    },

    async insertStep(tx, row) {
      const rows = await tx.insert(stalkerSteps).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("stalker_steps 插入后未读回记录");
      return created;
    },
  };
}
