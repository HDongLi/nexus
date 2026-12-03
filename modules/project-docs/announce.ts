import { ENTRY_CHANGED, ENTRY_DELETED, type ChangeAction, type EntryKind } from "./events.ts";
import type { ProjectDocsContext } from "./shared.ts";

/**
 * 盘上改完之后记事件（规格 PD-43、PD-45；设计 10「事件」的「盘上的改动在事务之前」，2026-12-03 T-0091）。
 * 新建、改名、复制、移动、写文本、删除：盘上的改动在事务之前，这些用例在库里只有事件这一样写入，事件自己占一个事务。
 * 事件写不进去（事务回滚）时盘上的改动不回滚，只回 500、记错误日志（由处理函数那一层接）。两个键集合严格按 events.ts。
 * 收口的事件不在这里——它和记录的更新在同一个事务里（settle.ts）。
 */
export async function announce(
  ctx: ProjectDocsContext,
  event: { type: typeof ENTRY_CHANGED | typeof ENTRY_DELETED; payload: unknown },
  projectId: string,
  traceId: string | undefined,
): Promise<void> {
  await ctx.deps.db.transaction((tx) =>
    ctx.emit(tx, event.type, projectId, event.payload, traceId),
  );
}

export async function announceChanged(
  ctx: ProjectDocsContext,
  change: { projectId: string; path: string; action: ChangeAction; actorId: string },
  traceId: string | undefined,
): Promise<void> {
  await announce(ctx, { type: ENTRY_CHANGED, payload: change }, change.projectId, traceId);
}

export async function announceDeleted(
  ctx: ProjectDocsContext,
  removed: {
    projectId: string;
    path: string;
    kind: EntryKind;
    files: number;
    bytes: number;
    actorId: string;
  },
  traceId: string | undefined,
): Promise<void> {
  await announce(ctx, { type: ENTRY_DELETED, payload: removed }, removed.projectId, traceId);
}
