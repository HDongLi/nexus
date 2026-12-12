import type { Tx } from "@nexus/db";
import type { StalkerExecutionStage, StalkerMatrixState } from "@nexus/stalker";
import { SUBITEM_SETTLED } from "./events.ts";
import type { StalkerItemRow } from "./schema.ts";
import type { StalkerContext } from "./shared.ts";

/**
 * 子单全部收口后自动唤醒在途父单（2026-12-12 T-0135，设计 §3.3 第 3 条）。
 * 单独成文件：步进引擎要调它、子单派生又要调步进引擎，放进 subitems.ts 会成环。
 */

/** 在途父单派生出来的子单的 source_kind；退回重开的周期链也挂 parent_item_id，但父单已封存，不在此列。 */
export const SUBITEM_SOURCE_KIND = "subitem" as const;

/** 父单恢复到的活跃执行阶段：有沙盒/会话在跑回 in_sandbox，有任务在排回 queued，否则 idle。 */
export function restoredExecutionStageOf(parent: StalkerItemRow): StalkerExecutionStage {
  if (parent.sandboxId !== null || parent.sessionId !== null) return "in_sandbox";
  if (parent.taskId !== null) return "queued";
  return "idle";
}

/**
 * 在子单刚进 declare 的同一事务里调用：锁读父单，父单仍在途且挂着 awaiting_child、名下已无未结子单时，
 * 恢复父单执行阶段并发 stalker.subitem.settled。父单的矩阵态、球权与 hop_count 一律不动。
 * 并发两张子单同时收口时，后拿到父单行锁的那一笔才数得到 0，只唤醒一次。
 */
export async function settleParentIfReady(
  ctx: StalkerContext,
  tx: Tx,
  child: StalkerItemRow,
  occurredAt: string,
  traceId: string | undefined,
): Promise<boolean> {
  if (!child.isTerminal || child.parentItemId === null) return false;
  if (child.sourceKind !== SUBITEM_SOURCE_KIND) return false;
  const { repo } = ctx.deps;
  const parent = await repo.lockItemForUpdate(tx, child.parentItemId);
  if (parent === undefined || parent.isTerminal || parent.executionStage !== "awaiting_child") {
    return false;
  }
  if ((await repo.countOpenChildren(tx, parent.id)) > 0) return false;

  const restored = restoredExecutionStageOf(parent);
  await repo.updateItem(tx, parent.id, {
    executionStage: restored,
    updatedAt: new Date(occurredAt),
  });
  await ctx.emit(
    tx,
    SUBITEM_SETTLED,
    {
      parentItemId: parent.id,
      settledChildItemId: child.id,
      totalSubitems: await repo.countChildren(tx, parent.id),
      projectId: parent.projectId,
      parentState: parent.matrixState as StalkerMatrixState,
      restoredExecutionStage: restored,
    },
    { subject: parent.id, traceId, occurredAt },
  );
  return true;
}
