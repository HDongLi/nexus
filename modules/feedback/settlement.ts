import { randomUUID } from "node:crypto";
import { ITEM_COMPLETED, ITEM_RETURNED, type ReturnCause } from "./events.ts";
import { sweepOrphans } from "./orphans.ts";
import { completedNotice, returnedNotice } from "./sentences.ts";
import type { FeedbackContext, SettledFacts } from "./shared.ts";

/**
 * 任务收场的处置与启动对账（规格 FB-26 到 FB-30；设计 11「任务收场的处置」「启动对账」）。
 * 三个来路都走同一个处置 onTaskSettled：队列的回调（onSettled）、接受之后的那一眼（FB-25）、启动对账。
 * 「核对现状再写」让它幂等：回调先到、那一眼后到，或者反过来，第二次都是 0 行。
 * 只认意见此刻指着的任务（FB-27）：意见已回到待分拣（任务编号清了）、或者后来接受了另一条，旧任务的通知对不上，就不动它。
 */

type Outcome =
  | { kind: "done"; mergeCommit: string }
  | { kind: "returned"; cause: ReturnCause; reason: string };

/** 还在途的三种：处置什么都不做。 */
function inFlight(status: string): boolean {
  return status === "queued" || status === "running" || status === "waiting";
}

/** 收场的三种翻成处置；别的是调用方的错，当场抛。 */
function outcomeOf(status: string, mergeCommit: string, reason: string): Outcome {
  if (status === "done") return { kind: "done", mergeCommit };
  if (status === "failed" || status === "canceled")
    return { kind: "returned", cause: status, reason };
  throw new Error(`任务 ${status} 不在收场的三种里`);
}

/**
 * 同一个处置，一个事务：改意见行＋插一条通知＋发事件。意见此刻指着这条任务的、已进队列的才动；
 * 动了回 true，没动回 false（事务照常提交，什么都没改）。
 */
async function apply(ctx: FeedbackContext, taskId: string, outcome: Outcome): Promise<boolean> {
  const now = ctx.now();
  const settledRow = await ctx.deps.db.transaction(async (tx) => {
    const patch =
      outcome.kind === "done"
        ? {
            status: "done",
            mergeCommit: outcome.mergeCommit === "" ? null : outcome.mergeCommit,
            updatedAt: now,
          }
        : { status: "pending", taskId: null, updatedAt: now };
    const row = await ctx.deps.repo.settleTask(tx, taskId, patch);
    // 0 行：意见此刻指着的不是这条任务（或已经不在已进队列）——不动、不发事件（规格 FB-27）。
    if (row === undefined) return undefined;
    const text =
      outcome.kind === "done"
        ? completedNotice(outcome.mergeCommit)
        : returnedNotice(taskId, outcome.cause, outcome.reason);
    // 通知是平台写的：created_by_id 是空；事件不带 actorId、traceId。
    await ctx.deps.repo.insertPost(tx, {
      id: randomUUID(),
      itemId: row.id,
      kind: "notice",
      createdById: null,
      text,
      at: now,
    });
    const base = { itemId: row.id, projectId: row.projectId, taskId };
    if (outcome.kind === "done") {
      await ctx.emit(
        tx,
        ITEM_COMPLETED,
        row.id,
        { ...base, mergeCommit: outcome.mergeCommit },
        undefined,
      );
    } else {
      await ctx.emit(tx, ITEM_RETURNED, row.id, { ...base, cause: outcome.cause }, undefined);
    }
    return row;
  });
  if (settledRow === undefined) return false;
  await ctx.notifyDevRemoteChanged(settledRow);
  return true;
}

/** 唯一的入口用例（设计 11）：队列出口的收场事实 → 完结或回到待分拣。 */
export async function onTaskSettled(ctx: FeedbackContext, facts: SettledFacts): Promise<void> {
  await apply(ctx, facts.taskId, outcomeOf(facts.status, facts.mergeCommit, facts.reason));
}

/**
 * 写完看一眼（规格 FB-25）：接受的事务提交之后问一次队列这条任务此刻的状态。
 * 已收场的不等通知，当场走处置；找不到（不该发生）什么都不做，等通知；在途的不动。
 */
export async function glance(ctx: FeedbackContext, taskId: string): Promise<void> {
  const facts = await ctx.deps.queue.taskFactsOf(taskId);
  if (facts === undefined) return;
  const { status } = facts;
  if (status !== "done" && status !== "failed" && status !== "canceled") return;
  await onTaskSettled(ctx, { ...facts, status });
}

/**
 * 启动对账（规格 FB-29）：对每条已进队列且指着任务的意见（按更新时间先后）问一次事实。
 * 已收场的走处置补上那条时间线和事件；还在途的不动；找不到的回到待分拣、通知写明（cause 是 missing，裁决 3）。
 * 一条出错只影响这一条（记错误日志、往下走），不挡启动；没补上的留到下次启动。
 * 第二步（2026-12-03 T-0093 审查的观察 b，编排者定）：反过来把没有意见指着的排队任务取消掉（orphans.ts）。
 * 组合根等它做完才听端口（compose.ts）：第一拍里就可能收场任务、触发回调，先对完账再放它跑。
 */
export async function reconcileAtBoot(ctx: FeedbackContext): Promise<{ handled: number }> {
  const { db, log, queue } = ctx.deps;
  const queued = await ctx.deps.repo.listQueued(db);
  let handled = 0;
  for (const item of queued) {
    const taskId = item.taskId;
    if (taskId === null) continue;
    try {
      const facts = await queue.taskFactsOf(taskId);
      if (facts !== undefined && inFlight(facts.status)) continue;
      const outcome: Outcome =
        facts === undefined
          ? { kind: "returned", cause: "missing", reason: "" }
          : outcomeOf(facts.status, facts.mergeCommit, facts.reason);
      if (await apply(ctx, taskId, outcome)) handled += 1;
    } catch (err: unknown) {
      log.error({ err, itemId: item.id, taskId }, "启动对账时这一条意见没有补上");
    }
  }
  await sweepOrphans(ctx);
  return { handled };
}
