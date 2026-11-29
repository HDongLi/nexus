import { TASK_WAITING } from "./events.ts";
import type { QueueContext } from "./shared.ts";
import { REASONS } from "./waiting.ts";

/**
 * 启动对账（规格 Q-48、Q-30；设计 05「派发器」的平台启动一段）。拆出自己的文件只因为行数上限：
 * 组合根在会话模块的 reconcileAtBoot() 之后调它（会话对账先把手里的进程状态收干净），然后才叫醒一拍。
 *
 * 库里在跑的任务逐条置等人，原因「平台重启时这个任务正在做」，发 queue.task.waiting、cause 是 restart；
 * 排队的不动。不自动合入，不自动重派，哪怕任务分支上有提交——没交回执的一律转给人（规格裁决 1）。
 * 置等人时 waiting_seq 记会话此刻的 lastSeq（每条读一次快照）：重启前的旧对话不会被当成「有人回了话」。
 */
export async function reconcileAtBoot(ctx: QueueContext): Promise<number> {
  const { db, repo } = ctx.deps;
  const tasks = await repo.listInStatus(db, ["running"]);
  let count = 0;
  for (const task of tasks) {
    const snap =
      task.sandboxId === null ? undefined : await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
    const row = await db.transaction(async (tx) => {
      const updated = await ctx.transition(tx, task, {
        status: "waiting",
        reason: REASONS.restart,
        waitingSeq: snap?.session?.lastSeq ?? 0,
        idleSince: null,
      });
      if (updated === undefined) return undefined;
      await ctx.emit(
        tx,
        TASK_WAITING,
        task.id,
        {
          taskId: task.id,
          projectId: task.projectId,
          sandboxId: task.sandboxId ?? "",
          cause: "restart",
        },
        undefined,
      );
      return updated;
    });
    if (row !== undefined) count += 1;
  }
  return count;
}
