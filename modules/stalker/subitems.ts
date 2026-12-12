import type { StalkerBallHolder } from "@nexus/stalker";
import { createHash } from "node:crypto";
import { StalkerError, stalkerErrorCodes } from "./codes.ts";
import { ITEM_OPENED } from "./events.ts";
import { applyStepsInTx } from "./projector-engine.ts";
import type { StalkerItemRow } from "./schema.ts";
import {
  toStalkerItemView,
  type CreateStalkerSubitemInput,
  type StalkerItemView,
} from "./schemas.ts";
import type { StalkerCaller, StalkerContext } from "./shared.ts";
import { SUBITEM_SOURCE_KIND } from "./subitem-settle.ts";

/**
 * 在途父单派生并发子请示 / 子提问（2026-12-12 T-0135，设计 §3.3 第 1–2 条）。
 * 子单是一张独立追溯项：自己的 8×8 步进、死线与违约；父单只把执行阶段挂成 awaiting_child，
 * 矩阵态、球权与 hop_count 一律不动——派生子事务不是纵向转呈，不消耗父单跳数。
 */

const NOT_FOUND_MESSAGE = "没有这条任务追溯记录";

/** 可见：系统管理员、提单人本人，或对所属工程有研发编辑权（与 GET /items/{itemId} 同口径）。 */
export async function canSeeItem(
  ctx: StalkerContext,
  caller: StalkerCaller,
  row: StalkerItemRow,
): Promise<boolean> {
  if (caller.isAdmin || row.submitterId === caller.id) return true;
  return row.projectId !== null && (await ctx.deps.canEditProject(caller, row.projectId));
}

/**
 * 子单关联键由父单与幂等键确定性导出：重发同一幂等键落到同一个键上，
 * 配合父单行锁，(parentItemId, idempotencyKey) 幂等不需要另起一列。
 */
export function subitemCorrelationKey(parent: StalkerItemRow, idempotencyKey: string): string {
  const hash = createHash("sha256")
    .update(`${parent.id}\n${idempotencyKey}`)
    .digest("hex")
    .slice(0, 16);
  return `${parent.correlationKey}:sub:${hash}`;
}

function defaultSubitemBall(
  parent: StalkerItemRow,
  kind: CreateStalkerSubitemInput["kind"],
): StalkerBallHolder {
  if (kind === "query" && parent.submitterId !== null) {
    return { kind: "submitter", targetId: parent.submitterId, label: "提单人（子提问待答复）" };
  }
  return {
    kind: "project_admin",
    targetId: parent.projectId,
    label: kind === "query" ? "工程管理员（子提问待答复）" : "工程管理员（子请示待裁决）",
  };
}

export interface CreateSubitemResult {
  item: StalkerItemView;
  parent: StalkerItemView;
  deduplicated: boolean;
}

export async function createSubitemForCaller(
  ctx: StalkerContext,
  caller: StalkerCaller,
  parentItemId: string,
  input: CreateStalkerSubitemInput,
  traceId: string | undefined,
): Promise<CreateSubitemResult> {
  const { db, repo } = ctx.deps;
  const visible = await repo.findById(db, parentItemId);
  if (visible === undefined || !(await canSeeItem(ctx, caller, visible))) {
    throw new StalkerError(404, stalkerErrorCodes.itemNotFound, NOT_FOUND_MESSAGE);
  }
  if (
    !caller.isAdmin &&
    (visible.projectId === null || !(await ctx.deps.canEditProject(caller, visible.projectId)))
  ) {
    throw new StalkerError(
      403,
      stalkerErrorCodes.forbidden,
      "仅系统管理员或本工程研发编辑者可以派生子请示或子提问",
    );
  }

  const nowIso = ctx.now().toISOString();
  const outcome = await db.transaction(async (tx) => {
    // 先锁父单：同一父单的并发派生在此串行，幂等查重与 awaiting_child 置位都在锁内完成
    const parent = await repo.lockItemForUpdate(tx, parentItemId);
    if (parent === undefined) {
      throw new StalkerError(404, stalkerErrorCodes.itemNotFound, NOT_FOUND_MESSAGE);
    }
    const correlationKey = subitemCorrelationKey(parent, input.idempotencyKey);
    const existing = await repo.findByCorrelationKey(tx, correlationKey);
    if (existing !== undefined && existing.parentItemId === parent.id) {
      return { item: existing, parent, deduplicated: true };
    }
    if (parent.isTerminal) {
      throw new StalkerError(
        409,
        stalkerErrorCodes.alreadyTerminal,
        "父单已处于 declare 封存终态，不能再派生子事务",
      );
    }

    const child = await applyStepsInTx(
      ctx,
      tx,
      null,
      {
        correlationKey,
        parentItemId: parent.id,
        sourceKind: SUBITEM_SOURCE_KIND,
        title: input.title,
        projectId: parent.projectId,
        submitterId: parent.submitterId,
      },
      [
        {
          to: input.kind,
          direction: "up",
          isSubitem: true,
          occurredAt: nowIso,
          ballWith: input.ballWith ?? defaultSubitemBall(parent, input.kind),
          deadlineAt: input.deadlineAt ?? null,
          executionStage: "idle",
        },
      ],
      {
        summary: input.summary,
        actorId: caller.id,
        idempotencyKeyBase: `sub:${parent.id}:${encodeURIComponent(input.idempotencyKey)}`,
        traceId,
      },
      true,
    );
    if (child === null) throw new Error("子单开卷后未能取得追溯项");

    const suspended =
      (await repo.updateItem(tx, parent.id, {
        executionStage: "awaiting_child",
        updatedAt: new Date(nowIso),
      })) ?? parent;

    await ctx.emit(
      tx,
      ITEM_OPENED,
      {
        itemId: child.id,
        parentItemId: parent.id,
        correlationKey: child.correlationKey,
        projectId: child.projectId,
        kind: input.kind,
        ballKind: child.ballKind,
        deadlineAt: child.deadlineAt ? child.deadlineAt.toISOString() : null,
        actorId: caller.id,
      },
      { subject: child.id, traceId, occurredAt: nowIso },
    );
    return { item: child, parent: suspended, deduplicated: false };
  });

  if (!outcome.deduplicated) ctx.deps.eventLog.notify();
  return {
    item: toStalkerItemView(outcome.item),
    parent: toStalkerItemView(outcome.parent),
    deduplicated: outcome.deduplicated,
  };
}
