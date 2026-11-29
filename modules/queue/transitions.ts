import { taskStatusSchema, type TaskStatus } from "./schemas.ts";

/**
 * 任务的状态机（规格 Q-13 的表）。任务的状态只按这张表走，没有别的路；表外迁移一律拒绝。
 * 纯函数、表驱动：用例层先挡一道，仓储的 transition 再核对一次「现在确实是这个状态」才写。
 *
 * 2026-11-29 实现定下：状态不动的记账（置顶、派发先记账、挪游标、收场后记处置时刻）不是迁移，
 * 不在这张表里，一律放行——表管的是「从一种状态到另一种状态」。
 *
 * 2026-11-29 实弹补「排队 → 失败」：规格表里「派发连续不成」挂在「在跑 → 失败」下，可派发是跨拍的两段
 * （设计 05），置在跑只能在就绪之后——没派成的任务一直在排队，满 3 次只能从排队直接到失败。
 * 表里原先没有这一条，第一次跑 Q-21 的集成用例时第三次没派成被表外迁移的断言拦下、任务卡在排队。
 */
export const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ["running", "failed", "canceled"],
  running: ["done", "waiting", "failed", "canceled"],
  waiting: ["running", "done", "canceled"],
  done: [],
  failed: ["queued"],
  canceled: ["queued"],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

/** 表外迁移当场抛：这是代码写错了，不是调用方的请求不对。 */
export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`任务的状态不能从 ${from} 迁到 ${to}（规格 Q-13 的表外迁移）`);
  }
}

/** 行上的状态列是文本：读出来认一次，不认识当场抛（账坏了不该被当成某一种状态往下走）。 */
export function statusOf(value: string): TaskStatus {
  const parsed = taskStatusSchema.safeParse(value);
  if (!parsed.success) throw new Error(`任务的状态不认识：${value}`);
  return parsed.data;
}
