import { platformCaller } from "@nexus/sessions";
import type { TaskRow } from "./repo.ts";
import type { LogThrottle } from "./throttle.ts";
import { guarded } from "./throttle.ts";
import type { QueueContext } from "./shared.ts";

/**
 * 收场的沙盒处置（设计 05「完成检测与收尾」的收场一段，规格 Q-35、Q-36、Q-38）。
 * 处置就是一次不带强制的 discardSandbox：它先判强制闸，有东西就直接回、什么都不动，闸就是「有没有东西可看」的判据；
 * 过了闸才强杀会话，杀完再数一遍（2026-11-30 T-0042 改的次序，旧的是先强杀再查闸）。
 * 队列永不带强制（规格 Q-36）：废弃被拒，说明沙盒上其实有东西，留给人。
 * 死工位（规格 Q-37）按这里的做法就是「待处置而没处置成的」：认领凭据只有一条——队列自己的任务记录指着谁。
 * 人建的、在跑或等人的任务的沙盒，任务记录没有指着它们的待处置项，永远不会被碰，哪怕名字以 task- 开头。
 */

/** 沙盒还没处置完的任务：收场了、记了待处置的沙盒、处置时刻还是空。 */
export function hasPendingDispose(task: TaskRow): boolean {
  return task.disposeSandboxId !== null && task.disposedAt === null;
}

async function markDisposed(ctx: QueueContext, task: TaskRow): Promise<void> {
  await ctx.transition(ctx.deps.db, task, { disposedAt: ctx.now() });
}

export async function dispose(ctx: QueueContext, task: TaskRow): Promise<void> {
  const sandboxId = task.disposeSandboxId;
  if (sandboxId === null || task.disposedAt !== null) return;
  const snap = await ctx.deps.sessions.sandboxSnapshot(sandboxId);
  // 行不在了、已废弃、已合入（会话模块合入时已经收回，A-54）：不用队列动手，直接记处置完毕。
  if (snap === undefined || snap.sandbox.discardedAt !== null || snap.sandbox.mergedAt !== null) {
    await markDisposed(ctx, task);
    return;
  }
  // 沙盒的会话正在处理（有人在用它）：这一拍不算死工位，下一拍再来（规格 Q-38）。
  if (snap.session?.working === true) return;
  const result = await ctx.deps.sessions.discardSandbox(
    platformCaller(),
    task.projectId,
    sandboxId,
    { force: false },
    undefined,
  );
  // ok：零提交又干净，废弃了。unmerged：有东西，留给人，记处置完毕、任务上留着沙盒编号。
  // not_found：行不在了。抛错的不在这时记：这一拍跳过，下一拍重试（调用方包着异常隔离）。
  if (result.kind === "ok" || result.kind === "unmerged" || result.kind === "not_found") {
    await markDisposed(ctx, task);
  }
}

/**
 * 把一批任务里待处置的各处置一遍，一条抛错只跳过它这一拍（规格 Q-49）。
 * 派发器一拍的 ⓪ 和 ② 用它；配额满时派发的那一步也先把待处置的收一遍（规格 Q-20）。
 */
export async function disposePending(
  ctx: QueueContext,
  tasks: readonly TaskRow[],
  throttle: LogThrottle,
  tickId: string,
): Promise<void> {
  for (const task of tasks) {
    if (!hasPendingDispose(task)) continue;
    await guarded(ctx.deps.log, throttle, { taskId: task.id, tickId, step: "dispose" }, () =>
      dispose(ctx, task),
    );
  }
}
