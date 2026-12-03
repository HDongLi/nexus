import type { TaskRow } from "./repo.ts";
import { prioritySchema, taskStatusSchema, type Priority, type TaskStatus } from "./schemas.ts";

/**
 * 派发次序与清单次序（设计 05「表」的「在途任务的排序是一个纯函数」，规格 Q-16）。
 * 清单和派发器用同一个函数：页面上看到的次序就是派发的次序。SQL 只管取行，这里只管排。
 */

const PRIORITY_RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };
/** 清单里在途的三种状态的先后：排队、在跑、等人（规格「路由与总则」）。 */
const STATUS_RANK: Record<TaskStatus, number> = {
  queued: 0,
  running: 1,
  waiting: 2,
  done: 3,
  failed: 3,
  canceled: 3,
};

/** 三档的次序表（规格 Q-11 的单元验收）：high 在前，normal 居中，low 最后。 */
export const PRIORITY_ORDER: readonly Priority[] = ["high", "normal", "low"];

/** 行上的优先级列是文本：读出来认一次，不认识当场抛。 */
export function priorityOf(value: string): Priority {
  const parsed = prioritySchema.safeParse(value);
  if (!parsed.success) throw new Error(`任务的优先级不认识：${value}`);
  return parsed.data;
}

function statusRank(value: string): number {
  const parsed = taskStatusSchema.safeParse(value);
  if (!parsed.success) throw new Error(`任务的状态不认识：${value}`);
  return STATUS_RANK[parsed.data];
}

/** 没收场的三种状态。 */
export function isOpenStatus(status: string): boolean {
  return status === "queued" || status === "running" || status === "waiting";
}

/** 次序比较认的几列。 */
type OrderKey = Pick<TaskRow, "pinnedAt" | "priority" | "createdAt" | "enqueueSeq" | "id">;

/**
 * 置顶的在前、后置顶的先；其次优先级高的先；再次入队早的先。
 * 入队时刻只记到毫秒：同一毫秒里的按库记的入队次序（enqueueSeq）分先后，不按编号——编号是随机的 UUID，
 * 按它排，同一毫秒里连着入队的几条（平台内的模块批量入队、时钟不动）次序就乱了（2026-12-03 T-0044，审查 D-07）。
 * 不同毫秒的照旧只看入队时刻。编号只留作最后的兜底：入队时刻和入队次序都相同的两条在库里不会有。
 */
export function compareForDispatch(a: OrderKey, b: OrderKey): number {
  const aPinned = a.pinnedAt !== null;
  const bPinned = b.pinnedAt !== null;
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  if (a.pinnedAt !== null && b.pinnedAt !== null) {
    const byPin = b.pinnedAt.getTime() - a.pinnedAt.getTime();
    if (byPin !== 0) return byPin;
  }
  const byPriority = PRIORITY_RANK[priorityOf(a.priority)] - PRIORITY_RANK[priorityOf(b.priority)];
  if (byPriority !== 0) return byPriority;
  const byAge = a.createdAt.getTime() - b.createdAt.getTime();
  if (byAge !== 0) return byAge;
  if (a.enqueueSeq !== b.enqueueSeq) return a.enqueueSeq < b.enqueueSeq ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 排队的那几条里排在最前的（规格 Q-16）：下一个被派发的那条。 */
export function pickNext(queued: readonly TaskRow[]): TaskRow | undefined {
  return [...queued].sort(compareForDispatch)[0];
}

/**
 * 清单不翻页（规格「路由与总则」）：没收场的全部在前——排队、在跑、等人，同一状态里按派发次序；
 * 其后是最近收场的，新的在前。
 */
export function orderForList(open: readonly TaskRow[], closed: readonly TaskRow[]): TaskRow[] {
  const head = [...open].sort(
    (a, b) => statusRank(a.status) - statusRank(b.status) || compareForDispatch(a, b),
  );
  const tail = [...closed].sort(
    (a, b) =>
      (b.finishedAt?.getTime() ?? 0) - (a.finishedAt?.getTime() ?? 0) ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  return [...head, ...tail];
}
