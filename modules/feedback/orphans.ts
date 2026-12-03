import { itemIdOfDedupeKey } from "./schemas.ts";
import type { FeedbackContext } from "./shared.ts";

/**
 * 没有意见指着的任务（2026-12-03 T-0093 审查的观察 a、b，编排者定）。接受是「先入队、后改意见」：
 * 请求里入队成了、改意见却对不上现状（几毫秒里别人把意见驳回或追问了），或者进程死在两步之间（重启之后），
 * 队列里就留下一来源是意见、却没有任何意见指着它的排队任务。留着它，派发器照派、代理交 done 照合入——
 * 被驳回的意见背后的活照样做了。所以当场取消（接受输给了别人的那一回、改意见那一步写库抛错的那一回，都在 triage.ts），
 * 启动对账再兜一次底（settlement.ts）。
 * 取消只经队列出口的用例（不读、不写队列表）；只对还在排队的，在途的不动（已经在做的活不替人叫停）。
 * 取消不成、出了错都只记日志：调用方的回话不变（接受回 409、启动照常往下走）。
 */

/** 任务上写的原因：平台常量，不带路径、不带正文（队列事实里 reason 的口径）。 */
export const ORPHAN_REASONS = {
  /** 接受的那一回输给了别人。 */
  lost: "意见已经被别人处理，这次接受作废",
  /** 接受的那一回，意见那边没记下来（写库抛错）。 */
  unwritten: "意见那边没有记下这次接受，这次接受作废",
  /** 启动对账兜底（编排者定的句子）。 */
  reconcile: "对账：没有意见指着这条任务",
} as const;

/**
 * 取消一条没有意见指着的排队任务。回 1 是取消了，0 是没有（不在排队中、找不到、入队时没记触发人，或者出了错）。
 * itemId 只为记日志（对账那条路是从判重键认出来的，认不出就是空）。
 */
export async function cancelOrphan(
  ctx: FeedbackContext,
  itemId: string | undefined,
  taskId: string,
  reason: string,
): Promise<number> {
  const { log, queue } = ctx.deps;
  try {
    const result = await queue.cancelQueued(taskId, reason);
    if (result.kind === "canceled") {
      log.warn({ itemId, taskId, reason }, "没有意见指着这条排队任务：已取消");
      return 1;
    }
    // 不在排队中（派发器抢了先）、找不到、入队时没记触发人：都不动，留一行给人看。
    log.warn({ itemId, taskId, outcome: result.kind }, "没有意见指着这条排队任务，但没取消成");
  } catch (err: unknown) {
    log.error({ err, itemId, taskId }, "取消没有意见指着的排队任务时出了错");
  }
  return 0;
}

/**
 * 启动对账的第二步（审查观察 b）：来源是意见、还在排队的任务逐条看——判重键指着的那条意见并不指着它的，取消。
 * 只能在启动对账里做：听端口之前没有进行中的接受，一条排队任务没有意见指着就一定是断了来路的。
 * 人在队列页重试过的（尝试次数大于 1）不清扫：那是人刚做的重试，不是断了来路的（复核留的，编排者定）。
 * 回取消了几条。
 */
export async function sweepOrphans(ctx: FeedbackContext): Promise<number> {
  const { db, repo, queue } = ctx.deps;
  let canceled = 0;
  for (const facts of await queue.queuedOfSource("feedback")) {
    // 判重键不是意见的记法：不是这条路上的，不动。
    const itemId = itemIdOfDedupeKey(facts.dedupeKey);
    if (itemId === undefined) continue;
    if (facts.attempt > 1) continue;
    const item = await repo.findById(db, itemId);
    if (item !== undefined && item.taskId === facts.taskId) continue;
    canceled += await cancelOrphan(ctx, itemId, facts.taskId, ORPHAN_REASONS.reconcile);
  }
  return canceled;
}
