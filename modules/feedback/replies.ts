import { randomUUID } from "node:crypto";
import { ITEM_REPLIED } from "./events.ts";
import { decide, statusOf } from "./state.ts";
import { textProblem } from "./schemas.ts";
import {
  MESSAGES,
  type Caller,
  type FeedbackContext,
  type FeedbackView,
  type Invalid,
  type ItemQueued,
  type NotFound,
  type NotPending,
  type Ok,
  type RateLimited,
} from "./shared.ts";
import { viewOf } from "./items.ts";

/**
 * 追加留言与重开（规格 FB-13、FB-14；设计 11「追加留言与重开」）：过了形状之后依次——
 * 是本人 → 正文 → 状态 → 限频 → 一个事务。
 * 待分拣下的留言只追加时间线（不改状态、不改更新时间）；追问中、完结、已驳回回到待分拣（重开），
 * 任务编号和合并提交都清掉（裁决 7）；已进队列 409，时间线不变、不发事件。
 */

export type ReplyResult =
  | Ok<FeedbackView>
  | NotFound
  | Invalid
  | ItemQueued
  | NotPending
  | RateLimited;

export async function reply(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  text: string,
  traceId: string | undefined,
): Promise<ReplyResult> {
  const { db } = ctx.deps;
  const item = await ctx.deps.repo.findById(db, feedbackId);
  // 是本人：不是，或编号不存在，同一句 404（规格 FB-05）。
  if (item === undefined || item.createdById !== caller.id) {
    return { kind: "not_found", message: MESSAGES.noItem };
  }
  const trimmed = text.trim();
  const problem = textProblem(trimmed);
  if (problem !== undefined) return { kind: "invalid", field: "text", message: problem };

  // 核对现状再写，至多两轮：输给了几毫秒里改它的分拣人就重读一次再定。
  let current = item;
  for (let round = 0; round < 2; round += 1) {
    const status = statusOf(current.status);
    const verdict = decide(status, "submitter", "reply");
    // 表外只有一种到得了：已进队列。别的（代码写错了才会出现）按「别人刚改了它」回 409。
    if (!verdict.allowed) {
      return verdict.code === "item_queued" ? { kind: "item_queued" } : { kind: "not_pending" };
    }
    // 限频排在状态闸之后：被 409 拒掉的尝试不占窗口（设计 11「限频」）。
    const rate = ctx.rate.take(caller.id);
    if (!rate.ok) return { kind: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
    const now = ctx.now();
    const locked = await db.transaction(async (tx) => {
      const row = verdict.reopened
        ? await ctx.deps.repo.transition(tx, current.id, status, {
            status: "pending",
            taskId: null,
            mergeCommit: null,
            updatedAt: now,
          })
        : await ctx.deps.repo.lockInStatus(tx, current.id, status);
      if (row === undefined) return undefined;
      await ctx.deps.repo.insertPost(tx, {
        id: randomUUID(),
        itemId: current.id,
        kind: "user",
        createdById: caller.id,
        text: trimmed,
        at: now,
      });
      await ctx.emit(
        tx,
        ITEM_REPLIED,
        current.id,
        {
          itemId: current.id,
          projectId: current.projectId,
          reopened: verdict.reopened,
          actorId: caller.id,
        },
        traceId,
      );
      return row;
    });
    if (locked !== undefined) {
      const view = await viewOf(ctx, current.id, { userId: caller.id, internal: false });
      return view === undefined
        ? { kind: "not_found", message: MESSAGES.noItem }
        : { kind: "ok", value: view };
    }
    const fresh = await ctx.deps.repo.findById(db, current.id);
    if (fresh === undefined) return { kind: "not_found", message: MESSAGES.noItem };
    current = fresh;
  }
  // 两轮都对不上现状（几毫秒里被人改了两回）：按最后一次读到的状态回，页面会刷新再看。
  return statusOf(current.status) === "queued" ? { kind: "item_queued" } : { kind: "not_pending" };
}
