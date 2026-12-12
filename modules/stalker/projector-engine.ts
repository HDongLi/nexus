import type { Tx } from "@nexus/db";
import { advanceStalker, type AdvanceStalkerInput } from "@nexus/stalker";
import { randomUUID } from "node:crypto";
import { StalkerError } from "./codes.ts";
import { ITEM_STEPPED } from "./events.ts";
import type { StalkerItemRow } from "./schema.ts";
import { rowToGuardTuple, type RecordStalkerStepInput } from "./schemas.ts";
import type { StalkerContext } from "./shared.ts";
import { settleParentIfReady } from "./subitem-settle.ts";

/**
 * Stalker 矩阵步进持久化引擎与显式步进执行器（2026-12-10 T-0120，设计 3A §3.2 & §3.4）。
 */

export const MS_MINUTE = 60 * 1000;
export const MS_HOUR = 60 * MS_MINUTE;
export const DEADLINE_FEEDBACK_TRIAGE_MS = 48 * MS_HOUR;
export const DEADLINE_FEEDBACK_REPLY_MS = 72 * MS_HOUR;
export const DEADLINE_QUEUE_OR_SANDBOX_MS = 30 * MS_MINUTE;
export const DEADLINE_FOLLOW_UP_MS = 24 * MS_HOUR;

export function plusMs(iso: string, deltaMs: number): string {
  return new Date(Date.parse(iso) + deltaMs).toISOString();
}

export function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function strOf(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

export function numOf(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function computeSandboxTaskTag(taskId: string, attempt: number): string {
  return `task-${taskId.replaceAll("-", "").slice(0, 12)}-${String(attempt)}`;
}

export interface StepMeta {
  summary: string;
  actorId?: string | null | undefined;
  eventId?: number | null | undefined;
  idempotencyKeyBase: string;
  traceId?: string | undefined;
}

export interface NewItemSeed {
  correlationKey: string;
  parentItemId?: string | null;
  sourceKind: string;
  title: string;
  projectId?: string | null;
  feedbackItemId?: string | null;
  taskId?: string | null;
  sandboxId?: string | null;
  sessionId?: string | null;
  sandboxTaskTag?: string | null;
  submitterId?: string | null;
  hostNode?: string | null;
}

export async function allocateNewCycleKey(
  ctx: StalkerContext,
  tx: Tx,
  baseKey: string,
): Promise<{ correlationKey: string; parentItemId: string | null }> {
  const latest = await ctx.deps.repo.findLatestByCorrelationBase(tx, baseKey);
  if (latest === undefined) {
    return { correlationKey: baseKey, parentItemId: null };
  }
  let cycle = Math.max(1, await ctx.deps.repo.countByCorrelationBase(tx, baseKey));
  for (;;) {
    const candidate = `${baseKey}:r${String(cycle)}`;
    if ((await ctx.deps.repo.findByCorrelationKey(tx, candidate)) === undefined) {
      return { correlationKey: candidate, parentItemId: latest.id };
    }
    cycle += 1;
  }
}

export async function applyStepsInTx(
  ctx: StalkerContext,
  tx: Tx,
  existing: StalkerItemRow | null,
  seed: NewItemSeed | null,
  steps: readonly AdvanceStalkerInput[],
  meta: StepMeta,
  strictReject = false,
): Promise<StalkerItemRow | null> {
  if (steps.length === 0) return existing;
  const { repo } = ctx.deps;

  const firstKey = meta.idempotencyKeyBase;
  const dup = await repo.findStepByIdempotencyKey(tx, firstKey);
  if (dup !== undefined) {
    return (await repo.findById(tx, dup.itemId)) ?? existing;
  }

  let row = existing;
  let tuple = row ? rowToGuardTuple(row) : null;

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx]!;
    const occurredAt = step.occurredAt ?? ctx.now().toISOString();
    const res = advanceStalker(tuple, { ...step, occurredAt });
    if (!res.ok) {
      if (strictReject) {
        throw new StalkerError(409, res.code, res.message, { expectedNext: res.expectedNext });
      }
      ctx.deps.log.warn(
        { code: res.code, message: res.message, key: meta.idempotencyKeyBase },
        "Stalker 投射步进被 8×8 矩阵守卫跳过",
      );
      return row;
    }

    const fromState = tuple?.state ?? null;
    const fromStatus = row?.status ?? null;
    const atDate = new Date(occurredAt);
    const deadlineDate = res.next.deadlineAt ? new Date(res.next.deadlineAt) : null;
    const breachedDate = res.next.breachedAt ? new Date(res.next.breachedAt) : null;

    if (row === null) {
      if (seed === null) throw new Error("未开卷状态缺少 NewItemSeed");
      row = await repo.insertItem(tx, {
        id: randomUUID(),
        correlationKey: seed.correlationKey,
        parentItemId: seed.parentItemId ?? null,
        sourceKind: seed.sourceKind,
        title: seed.title,
        projectId: seed.projectId ?? null,
        feedbackItemId: seed.feedbackItemId ?? null,
        taskId: seed.taskId ?? null,
        sandboxId: seed.sandboxId ?? null,
        sessionId: seed.sessionId ?? null,
        sandboxTaskTag: seed.sandboxTaskTag ?? null,
        submitterId: seed.submitterId ?? null,
        hostNode: seed.hostNode ?? null,
        matrixState: res.next.state,
        status: res.status,
        resolution: res.next.resolution,
        ballKind: res.next.ballWith.kind,
        ballTargetId: res.next.ballWith.targetId,
        ballLabel: res.next.ballWith.label,
        expectedNext: res.expectedNext,
        queryStreak: res.next.queryStreak,
        hopCount: res.next.hopCount,
        maxHops: res.next.maxHops,
        deadlineAt: deadlineDate,
        breachedAt: breachedDate,
        isTerminal: res.isTerminal,
        executionStage: res.next.executionStage,
        hasPledged: res.next.hasPledged,
        breachKind: res.next.breachKind,
        lastEventId: meta.eventId ?? null,
        createdAt: atDate,
        updatedAt: atDate,
      });
    } else {
      const updated = await repo.updateItem(tx, row.id, {
        matrixState: res.next.state,
        status: res.status,
        resolution: res.next.resolution,
        ballKind: res.next.ballWith.kind,
        ballTargetId: res.next.ballWith.targetId,
        ballLabel: res.next.ballWith.label,
        expectedNext: res.expectedNext,
        queryStreak: res.next.queryStreak,
        hopCount: res.next.hopCount,
        maxHops: res.next.maxHops,
        deadlineAt: deadlineDate,
        breachedAt: breachedDate,
        isTerminal: res.isTerminal,
        executionStage: res.next.executionStage,
        hasPledged: res.next.hasPledged,
        breachKind: res.next.breachKind,
        ...(meta.eventId === undefined ? {} : { lastEventId: meta.eventId }),
        updatedAt: atDate,
      });
      if (updated !== undefined) row = updated;
    }

    const stepKey = idx === 0 ? firstKey : `${firstKey}:${String(idx + 1)}`;
    await repo.insertStep(tx, {
      itemId: row.id,
      projectId: row.projectId,
      eventId: meta.eventId ?? null,
      idempotencyKey: stepKey,
      fromState,
      toState: res.next.state,
      direction: step.direction,
      fromStatus,
      toStatus: res.status,
      ballKind: res.next.ballWith.kind,
      ballLabel: res.next.ballWith.label,
      queryStreak: res.next.queryStreak,
      hopCount: res.next.hopCount,
      summary: meta.summary,
      actorId: meta.actorId ?? null,
      occurredAt: atDate,
    });

    await ctx.emit(
      tx,
      ITEM_STEPPED,
      {
        itemId: row.id,
        correlationKey: row.correlationKey,
        projectId: row.projectId,
        fromState,
        toState: res.next.state,
        direction: step.direction,
        status: res.status,
        ballKind: res.next.ballWith.kind,
        queryStreak: res.next.queryStreak,
        hopCount: res.next.hopCount,
        deadlineAt: res.next.deadlineAt,
        isTerminal: res.isTerminal,
        triggerEventId: meta.eventId ?? null,
      },
      { subject: row.id, traceId: meta.traceId, occurredAt },
    );

    // 2026-12-12 T-0135：子单经显式步进或事件投射进 declare，同事务唤醒等子单的在途父单
    if (res.isTerminal) await settleParentIfReady(ctx, tx, row, occurredAt, meta.traceId);

    tuple = res.next;
  }

  return row;
}

export function explicitStepStorageKey(correlationKey: string, idempotencyKey: string): string {
  // 2026-12-11 审查 #247 H-1：显式 API 幂等键加 api: 隔离前缀并绑定 URL 编码后的 correlationKey，
  // 彻底隔离自动投射（ev:*）与超期扫描（overdue:*）命名空间，阻断跨工程 IDOR 探测与未来事件投射毒化。
  return `api:${encodeURIComponent(correlationKey)}:${idempotencyKey}`;
}

export async function executeExplicitRecordStep(
  ctx: StalkerContext,
  actorId: string,
  input: RecordStalkerStepInput,
  traceId: string | undefined,
  options?: { isAdmin?: boolean; authorizedProjectId?: string | null },
): Promise<{ item: StalkerItemRow; deduplicated: boolean }> {
  const { db, repo } = ctx.deps;
  const nowIso = ctx.now().toISOString();
  const storageKey = explicitStepStorageKey(input.correlationKey, input.idempotencyKey);

  const outcome = await db.transaction(async (tx) => {
    const existingStep = await repo.findStepByIdempotencyKey(tx, storageKey);
    if (existingStep !== undefined) {
      const existingItem = await repo.findById(tx, existingStep.itemId);
      if (existingItem !== undefined && existingItem.correlationKey === input.correlationKey) {
        return { item: existingItem, deduplicated: true };
      }
    }

    const existingItem = await repo.findByCorrelationKey(tx, input.correlationKey);
    if (
      existingItem !== undefined &&
      options?.isAdmin === false &&
      existingItem.projectId !== (options.authorizedProjectId ?? null) &&
      existingItem.submitterId !== actorId
    ) {
      throw new StalkerError(404, "not_found", "没有这条任务追溯记录");
    }

    const seed =
      existingItem === undefined
        ? {
            correlationKey: input.correlationKey,
            sourceKind: "custom",
            title: input.title ?? input.correlationKey,
            projectId: input.projectId ?? null,
          }
        : null;

    const updated = await applyStepsInTx(
      ctx,
      tx,
      existingItem ?? null,
      seed,
      [
        {
          to: input.toState,
          direction: input.direction,
          occurredAt: nowIso,
          ...(input.ballWith === undefined ? {} : { ballWith: input.ballWith }),
          ...(input.deadlineAt === undefined ? {} : { deadlineAt: input.deadlineAt }),
          ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
        },
      ],
      {
        summary: input.summary,
        actorId,
        idempotencyKeyBase: storageKey,
        traceId,
      },
      true,
    );
    if (!updated) throw new Error("步进执行后未能取得追溯项");
    return { item: updated, deduplicated: false };
  });

  if (!outcome.deduplicated) {
    ctx.deps.eventLog.notify();
  }
  return outcome;
}
