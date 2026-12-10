import { randomUUID } from "node:crypto";
import type { InspectionHit } from "@nexus/sessions";
import { ITEM_ACCEPTED, ITEM_NOTED, ITEM_QUESTIONED, ITEM_REJECTED } from "./events.ts";
import { viewOf } from "./items.ts";
import { ORPHAN_REASONS, cancelOrphan } from "./orphans.ts";
import type { ItemRow } from "./repo.ts";
import { acceptedAnswer } from "./sentences.ts";
import { decide, statusOf } from "./state.ts";
import { dedupeKeyOf, textProblem } from "./schemas.ts";
import { glance } from "./settlement.ts";
import {
  MESSAGES,
  type Blocked,
  type Caller,
  type FeedbackContext,
  type FeedbackView,
  type Invalid,
  type ManagedOnDev,
  type NotFound,
  type NotPending,
  type Ok,
  type WiringError,
} from "./shared.ts";

/**
 * 分拣的四个动作（规格 FB-18 到 FB-21、FB-23 到 FB-25；设计 11「接受进队列」「驳回、追问、内部备注」）。
 * 分拣人就是管理员，由路由的访问级别保证，用例里不再判。写库和发事件在同一个事务里；调队列在事务之外。
 */

export type TriageResult = Ok<FeedbackView> | NotFound | NotPending | Invalid | ManagedOnDev;
export type AcceptResult =
  | Ok<{ view: FeedbackView; taskId: string; hits: readonly InspectionHit[] }>
  | NotFound
  | NotPending
  | Invalid
  | Blocked
  | WiringError;

const okView = (view: FeedbackView | undefined): TriageResult =>
  view === undefined
    ? { kind: "not_found", message: MESSAGES.noItem }
    : { kind: "ok", value: view };

/**
 * 接受进队列：先入队、后改意见，写完看一眼（设计 11 的八步）。
 * 「先入队、后改意见」有固有的两条缝（FB-24）：改意见那一步怎么没成，意见都不指着刚入的那条任务——写库抛错（回 500）
 * 和输给了几毫秒里驳回或追问它的人（回 409）都当场把那条任务取消（2026-12-03 T-0093 审查的观察 a 加复核，编排者定；
 * 原先留在队列里会被派发、做完照合入，见 orphans.ts）。分拣人再点一次，另起一条任务。
 * 例外是「提交成了、回执丢了」（T-0103，审查复核二的观察三）：事务报错而意见其实已写成、正指着那条任务——先重读认出来，
 * 不取消，当写成了往下走。
 * 进程死在两步之间的那一种，由启动对账兜底（settlement.ts）。
 */
export async function accept(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  text: string | undefined,
  traceId: string | undefined,
): Promise<AcceptResult> {
  const { db, log, queue } = ctx.deps;
  const item = await ctx.deps.repo.findById(db, feedbackId);
  if (item === undefined) return { kind: "not_found", message: MESSAGES.noItem };
  // 工程还在不在：管理员看得见全部在役的，假就是删了（题 7：待分拣的只能驳回或放着）。
  // 入队不建指向工程的外键，不先问这一句就会给一个删掉的工程入一条派不出去的任务。
  if (!(await ctx.deps.canSeeProject(caller, item.projectId))) {
    return { kind: "not_found", message: MESSAGES.projectDeleted };
  }
  const verdict = decide(statusOf(item.status), "triager", "accept");
  if (!verdict.allowed) return { kind: "not_pending" };
  // 任务文本：请求里的去掉首尾空白后非空就用它，空或没给就用意见的正文（规格 FB-18）。
  const given = text?.trim() ?? "";
  const taskText = given === "" ? item.text : given;
  const problem = textProblem(taskText);
  if (problem !== undefined) return { kind: "invalid", field: "text", message: problem };
  // 先入队（规格 FB-23）：入参恰好是六样。
  const enqueued = await queue.enqueueInternal({
    projectId: item.projectId,
    text: taskText,
    priority: "normal",
    source: "feedback",
    dedupeKey: dedupeKeyOf(item.id),
    createdById: caller.id,
  });
  if (enqueued.kind === "blocked") return { kind: "blocked", hits: [...enqueued.hits] };
  if (enqueued.kind === "invalid") {
    // 文本已经校验过，出现即接线错误：记错误日志、回 500。意见不变。
    log.error(
      { itemId: item.id, reason: enqueued.reason },
      "入队用例说入参不合：接受的任务文本已经校验过",
    );
    return { kind: "internal_error" };
  }
  const taskId = enqueued.task.id;
  const hits = enqueued.kind === "created" ? [...enqueued.hits] : [];
  // 后改意见：意见模块自己的事务（规格 FB-24）。
  const now = ctx.now();
  const slug = (await ctx.deps.slugOf(item.projectId)) ?? "（工程已删除）";
  const answer = acceptedAnswer(slug, taskId);
  const recordAcceptance = () =>
    db.transaction(async (tx) => {
      const row = await ctx.deps.repo.transition(tx, item.id, "pending", {
        status: "queued",
        taskId,
        updatedAt: now,
      });
      if (row === undefined) return undefined;
      await ctx.deps.repo.insertPost(tx, {
        id: randomUUID(),
        itemId: item.id,
        kind: "answer",
        createdById: caller.id,
        text: answer,
        at: now,
      });
      await ctx.emit(
        tx,
        ITEM_ACCEPTED,
        item.id,
        { itemId: item.id, projectId: item.projectId, taskId, actorId: caller.id },
        traceId,
      );
      return row;
    });
  let changed: ItemRow | undefined;
  try {
    changed = await recordAcceptance();
  } catch (err: unknown) {
    // 事务报了错也可能是「提交成了、回执丢了」（真库上连接恰好在提交之后、回话之前断掉）：先重读一眼（2026-12-03 T-0103，
    // 审查复核二的观察三）——意见已是已进队列且指着这条任务，就是写成了：不取消，当成功往下走（看一眼任务、照 200 回）。
    // 不重读就取消，取消的是意见正指着的那条任务，收场的回调随即把意见退回待分拣，提交人看到一条「没做成」。
    const fresh = await ctx.deps.repo.findById(db, item.id).catch(() => undefined);
    if (fresh === undefined || fresh.status !== "queued" || fresh.taskId !== taskId) {
      // 写库真的失败（回滚了）：意见没记下这次接受，刚入的那条任务就没有人指着——同一个请求里尽力取消（复核留的，
      // 编排者定）。不取消要等下一次启动才被清扫，这几秒里派发器就可能把它派出去。取消不成只记日志；错误照旧抛出去回 500。
      await cancelOrphan(ctx, item.id, taskId, ORPHAN_REASONS.unwritten);
      throw err;
    }
    changed = fresh;
  }
  if (changed === undefined) {
    const fresh = await ctx.deps.repo.findById(db, item.id);
    if (fresh === undefined) return { kind: "not_found", message: MESSAGES.noItem };
    // 两个管理员同时点：判重让两个人拿到同一条任务，意见已是已进队列且指着它——当成功往下走。
    if (fresh.status !== "queued" || fresh.taskId !== taskId) {
      // 意见刚被别人驳回、追问……：刚入的那条任务没有人指着，当场取消（审查观察 a，编排者定）。
      // 取消不成只记日志；意见不动，回 409。
      await cancelOrphan(ctx, item.id, taskId, ORPHAN_REASONS.lost);
      return { kind: "not_pending" };
    }
  }
  // 写完看一眼（规格 FB-25）：这一眼或随后的处置出了错只记日志、响应照旧 200——接受本身已经成了。
  try {
    await glance(ctx, taskId);
  } catch (err: unknown) {
    log.error({ err, itemId: item.id, taskId }, "接受之后看一眼任务出了错");
  }
  await ctx.notifyDevRemoteChanged(item);
  // liked 是这位管理员自己赞没赞（审查 D-01）；下面三个动作同。
  const view = await viewOf(ctx, item.id, { userId: caller.id, internal: true });
  if (view === undefined) return { kind: "not_found", message: MESSAGES.noItem };
  return { kind: "ok", value: { view, taskId, hits } };
}

/** 驳回、追问共用的那一段：状态闸 → 文本 → 一个事务（核对现状再写，0 行重读回 409）。 */
async function decideOn(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  text: string,
  traceId: string | undefined,
  action: "reject" | "question",
): Promise<TriageResult> {
  if (ctx.deps.managedOnDev) return { kind: "managed_on_dev" };
  const { db } = ctx.deps;
  const item = await ctx.deps.repo.findById(db, feedbackId);
  if (item === undefined) return { kind: "not_found", message: MESSAGES.noItem };
  const verdict = decide(statusOf(item.status), "triager", action);
  if (!verdict.allowed) return { kind: "not_pending" };
  // 理由和问题都是必给的（不能静默拒绝，规格 FB-19、FB-20）。
  const trimmed = text.trim();
  const problem = textProblem(trimmed);
  if (problem !== undefined) return { kind: "invalid", field: "text", message: problem };
  const now = ctx.now();
  const changed = await db.transaction(async (tx) => {
    const row = await ctx.deps.repo.transition(tx, item.id, "pending", {
      status: verdict.to,
      updatedAt: now,
    });
    if (row === undefined) return undefined;
    await ctx.deps.repo.insertPost(tx, {
      id: randomUUID(),
      itemId: item.id,
      kind: "answer",
      createdById: caller.id,
      text: trimmed,
      at: now,
    });
    await ctx.emit(
      tx,
      action === "reject" ? ITEM_REJECTED : ITEM_QUESTIONED,
      item.id,
      { itemId: item.id, projectId: item.projectId, actorId: caller.id },
      traceId,
    );
    return row;
  });
  // 回 0 行：这几毫秒里别人改了它，重读一次回 409。
  if (changed === undefined) return { kind: "not_pending" };
  await ctx.notifyDevRemoteChanged(changed);
  return okView(await viewOf(ctx, item.id, { userId: caller.id, internal: true }));
}

export function reject(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  text: string,
  traceId: string | undefined,
): Promise<TriageResult> {
  return decideOn(ctx, caller, feedbackId, text, traceId, "reject");
}

export function question(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  text: string,
  traceId: string | undefined,
): Promise<TriageResult> {
  return decideOn(ctx, caller, feedbackId, text, traceId, "question");
}

/** 内部备注（规格 FB-21）：没有状态闸（任何状态）；只插一条 internal，不改状态、不改更新时间。 */
export async function note(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  text: string,
  traceId: string | undefined,
): Promise<TriageResult> {
  if (ctx.deps.managedOnDev) return { kind: "managed_on_dev" };
  const { db } = ctx.deps;
  const item = await ctx.deps.repo.findById(db, feedbackId);
  if (item === undefined) return { kind: "not_found", message: MESSAGES.noItem };
  const trimmed = text.trim();
  const problem = textProblem(trimmed);
  if (problem !== undefined) return { kind: "invalid", field: "text", message: problem };
  // 过一下表（任何状态都允许）：代码写错了就抛，不让「备注」变成一条绕过状态机的路。
  if (!decide(statusOf(item.status), "triager", "note").allowed)
    throw new Error("内部备注对任何状态都该允许");
  const now = ctx.now();
  await db.transaction(async (tx) => {
    await ctx.deps.repo.insertPost(tx, {
      id: randomUUID(),
      itemId: item.id,
      kind: "internal",
      createdById: caller.id,
      text: trimmed,
      at: now,
    });
    await ctx.emit(tx, ITEM_NOTED, item.id, { itemId: item.id, actorId: caller.id }, traceId);
  });
  return okView(await viewOf(ctx, item.id, { userId: caller.id, internal: true }));
}
