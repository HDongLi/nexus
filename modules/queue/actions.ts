import { isUniqueViolation } from "@nexus/db";
import { platformCaller, type InspectionHit } from "@nexus/sessions";
import { TASK_CANCELED, TASK_ENQUEUED, TASK_PINNED, TASK_RESUMED } from "./events.ts";
import { priorityOf } from "./order.ts";
import { resumeText } from "./prompts.ts";
import type { TaskRow } from "./repo.ts";
import type { TaskStatus } from "./schemas.ts";
import { statusOf } from "./transitions.ts";
import type { Caller, QueueContext } from "./shared.ts";

/**
 * 人工操作：取消、置顶、继续、重试（设计 05「人工操作」，规格 Q-39 到 Q-43）。
 * 四个动作都是「读一行 → 按它的状态挑动作 → transition → 0 行就重读一次，按新状态回 409」。
 * 写库和发事件在同一个事务里；调会话模块的用例在事务之外。看得见工程的人都能做（规格裁决 7）。
 * 手改任意状态和人工收尾不做：动作只有这四个。
 * 另有一条没有触发人的取消（cancelQueued，2026-12-03 T-0093 审查的观察 a、b）：只对排队中的，别的模块清没有来路的任务时调。
 */

export type ActionName = "cancel" | "pin" | "resume" | "retry";
export type ActionRejection =
  | "task_closed"
  | "not_queued"
  | "not_waiting"
  | "not_retryable"
  | "sandbox_gone";

export type ActionResult =
  | { kind: "ok"; task: TaskRow }
  | { kind: "not_found" }
  | { kind: "rejected"; code: ActionRejection; detail?: string }
  /** 继续时检查件拦下了那一段话（规格 Q-09 的同一件）：任务还在等人。 */
  | { kind: "blocked"; hits: InspectionHit[] };

const CLOSED: readonly TaskStatus[] = ["done", "failed", "canceled"];

/** 状态不对时按它的状态回哪一个 409（设计 05「契约」的表）。回 undefined 是这个状态做得。 */
export function rejectionFor(action: ActionName, status: TaskStatus): ActionRejection | undefined {
  // 重试：不是失败也不是已取消都是它；已完成的也是它——queue_task_closed 那一码只管取消、置顶、继续。
  if (action === "retry")
    return CLOSED.includes(status) && status !== "done" ? undefined : "not_retryable";
  if (CLOSED.includes(status)) return "task_closed";
  if (action === "cancel") return undefined;
  if (action === "pin") return status === "queued" ? undefined : "not_queued";
  return status === "waiting" ? undefined : "not_waiting";
}

async function loadVisible(
  ctx: QueueContext,
  caller: Caller,
  projectId: string,
  taskId: string,
): Promise<TaskRow | undefined> {
  // 看不见和不存在回得一样（规格 Q-05）；任务不属于路径里的工程也是 404。
  if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
  const task = await ctx.deps.repo.findById(ctx.deps.db, taskId);
  return task !== undefined && task.projectId === projectId ? task : undefined;
}

/** 输了竞争之后重读一次，按新状态回 409；读不到了是 404。 */
async function reread(ctx: QueueContext, action: ActionName, task: TaskRow): Promise<ActionResult> {
  const fresh = await ctx.deps.repo.findById(ctx.deps.db, task.id);
  if (fresh === undefined) return { kind: "not_found" };
  return { kind: "rejected", code: rejectionFor(action, statusOf(fresh.status)) ?? "task_closed" };
}

export async function cancel(
  ctx: QueueContext,
  caller: Caller,
  projectId: string,
  taskId: string,
  traceId: string | undefined,
): Promise<ActionResult> {
  let task = await loadVisible(ctx, caller, projectId, taskId);
  if (task === undefined) return { kind: "not_found" };
  // 排队中的取消输给了派发器（这几毫秒里它置了在跑）：在跑也能取消，按新状态再来一次。
  for (let round = 0; round < 2; round += 1) {
    const rejection = rejectionFor("cancel", statusOf(task.status));
    if (rejection !== undefined) return { kind: "rejected", code: rejection };
    const outcome = await cancelOnce(ctx, caller.id, task, traceId, "");
    if (outcome !== undefined) return outcome;
    const fresh = await ctx.deps.repo.findById(ctx.deps.db, task.id);
    if (fresh === undefined) return { kind: "not_found" };
    task = fresh;
  }
  return { kind: "rejected", code: rejectionFor("cancel", statusOf(task.status)) ?? "task_closed" };
}

/**
 * 平台取消一条排队中的任务的几种回话（没有触发人的那一种取消，见 cancelQueued）。
 */
export type CancelQueuedResult =
  | { kind: "canceled"; task: TaskRow }
  | { kind: "not_found" }
  /** 不在排队中：在途的（在跑、等人）和已收场的不动。 */
  | { kind: "not_queued" }
  /** 入队时没有记触发人：queue.task.canceled 要带操作者（规格 Q-53 的事件表），发不出去，就不取消。 */
  | { kind: "no_creator" };

/**
 * 平台取消一条还在排队的任务（2026-12-03 T-0093 审查的观察 a、b，编排者定）：没有触发人——别的模块发现这条任务
 * 已经没有来路时调（意见模块：接受它的意见已被别人处理；启动对账时找不到指着它的意见）。
 * 操作者记入队的人（任务是替他排进去的，事件 queue.task.canceled 因此带得上操作者）；原因由调用方给，写进任务
 * （一句不带路径、不带正文的人话，调用方模块的常量）。不看可见性（没有人触发；平台没有可见性可判，规格裁决 5）；
 * 只对排队中的，在途的和已收场的不动。收场的回调照叫（同人工取消）；排队中的没有沙盒，不用叫醒一拍。
 */
export async function cancelQueued(
  ctx: QueueContext,
  taskId: string,
  reason: string,
): Promise<CancelQueuedResult> {
  const task = await ctx.deps.repo.findById(ctx.deps.db, taskId);
  if (task === undefined) return { kind: "not_found" };
  if (statusOf(task.status) !== "queued") return { kind: "not_queued" };
  const creator = task.createdById;
  if (creator === null) return { kind: "no_creator" };
  // 排队中的取消输给了派发器（这几毫秒里它置在跑）：对不上现状就是已经不在排队了，不动。
  const updated = await cancelOnce(ctx, creator, task, undefined, reason);
  return updated?.kind === "ok" ? { kind: "canceled", task: updated.task } : { kind: "not_queued" };
}

/**
 * 取消一次（核对现状再写）：actorId 是记进事件的操作者——人是本人（cancelQueued 那条路是入队的人）；
 * reason 是写进任务的原因（人工取消是空串）。
 */
async function cancelOnce(
  ctx: QueueContext,
  actorId: string,
  task: TaskRow,
  traceId: string | undefined,
  reason: string,
): Promise<ActionResult | undefined> {
  const sandboxId = task.sandboxId;
  // 带沙盒的（在跑、等人，或派发在途的）：先让它的沙盒会话停掉——立即回，收尾在会话模块的后台（规格 Q-39）。
  // 以平台替操作者的身份请：会话记的原因是 person，stopped 事件带操作者。
  if (sandboxId !== null) {
    const snap = await ctx.deps.sessions.sandboxSnapshot(sandboxId);
    if (snap !== undefined) {
      await ctx.deps.sessions.stopSession(
        platformCaller(actorId),
        task.projectId,
        snap.sandbox.sessionId,
        traceId,
      );
    }
  }
  const now = ctx.now();
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "canceled",
      reason,
      finishedAt: now,
      // 沙盒记为待处置（规格 Q-35）；排队中还没建沙盒的没有这一项。
      ...(sandboxId === null ? {} : { disposeSandboxId: sandboxId }),
    });
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      TASK_CANCELED,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId: sandboxId ?? "",
        actorId,
      },
      traceId,
    );
    return row;
  });
  // 取消是收场（2026-12-03 T-0093，设计 11）：事务提交之后、回 ok 之前叫一声接了回调的模块；对不上现状的那一次不叫。
  if (updated !== undefined) await ctx.notifySettled(updated);
  return updated === undefined ? undefined : { kind: "ok", task: updated };
}

export async function pin(
  ctx: QueueContext,
  caller: Caller,
  projectId: string,
  taskId: string,
  traceId: string | undefined,
): Promise<ActionResult> {
  const task = await loadVisible(ctx, caller, projectId, taskId);
  if (task === undefined) return { kind: "not_found" };
  const rejection = rejectionFor("pin", statusOf(task.status));
  if (rejection !== undefined) return { kind: "rejected", code: rejection };
  // 只对排队的：记下置顶的时刻。再置顶就是再更新一次，它排到其它置顶任务前面（规格 Q-40）。
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, { pinnedAt: ctx.now() });
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      TASK_PINNED,
      task.id,
      { taskId: task.id, projectId: task.projectId, actorId: caller.id },
      traceId,
    );
    return row;
  });
  return updated === undefined ? reread(ctx, "pin", task) : { kind: "ok", task: updated };
}

export async function resume(
  ctx: QueueContext,
  caller: Caller,
  projectId: string,
  taskId: string,
  traceId: string | undefined,
): Promise<ActionResult> {
  const task = await loadVisible(ctx, caller, projectId, taskId);
  if (task === undefined) return { kind: "not_found" };
  const rejection = rejectionFor("resume", statusOf(task.status));
  if (rejection !== undefined) return { kind: "rejected", code: rejection };
  if (task.sandboxId === null) return { kind: "rejected", code: "sandbox_gone" };
  const snap = await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
  // 沙盒已经被废弃的回 409，页面上指引用重试（规格 Q-41）。会话行不在了同样回不去。
  if (snap === undefined || snap.sandbox.discardedAt !== null || snap.session === undefined) {
    return { kind: "rejected", code: "sandbox_gone" };
  }
  // 把任务说明再发一遍给它的沙盒会话，前面加一句固定的说明；会话没在跑就拉起（规格 Q-41）。
  const sent = await ctx.deps.sessions.sendMessage(
    platformCaller(caller.id),
    task.projectId,
    snap.sandbox.sessionId,
    { text: resumeText(task.text) },
    traceId,
  );
  if (sent.kind === "blocked") return { kind: "blocked", hits: [...sent.hits] };
  if (sent.kind !== "ok") throw new Error("继续的话没有投进去：沙盒的会话不在了");
  // 发话之后会话没起来也不拦：下一拍按「会话停了」转回等人，原因写明代理没有起来。
  // 游标是发话之前记下的最大回执序号：只认这之后交来的回执（规格 Q-33）。回到在跑就重新数（轮数清零）。
  // 触发等人的回执序号一并清空（2026-11-30 T-0043）：这一行不再是「等人」，页面不再列那份裁决。
  const now = ctx.now();
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "running",
      reason: "",
      receiptSeq: snap.lastReceiptSeq,
      idleSince: now,
      conflictRounds: 0,
      mergeFailures: 0,
      waitingSeq: null,
      waitingReceiptSeq: null,
    });
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      TASK_RESUMED,
      task.id,
      { taskId: task.id, projectId: task.projectId, cause: "resume", actorId: caller.id },
      traceId,
    );
    return row;
  });
  return updated === undefined ? reread(ctx, "resume", task) : { kind: "ok", task: updated };
}

export async function retry(
  ctx: QueueContext,
  caller: Caller,
  projectId: string,
  taskId: string,
  traceId: string | undefined,
): Promise<ActionResult> {
  const task = await loadVisible(ctx, caller, projectId, taskId);
  if (task === undefined) return { kind: "not_found" };
  const rejection = rejectionFor("retry", statusOf(task.status));
  if (rejection !== undefined) return { kind: "rejected", code: rejection };
  const attempt = task.attempt + 1;
  try {
    const updated = await ctx.deps.db.transaction(async (tx) => {
      // 回到排队：清掉沙盒编号、原因和派发器的账；dispose_sandbox_id 不动（上一次的沙盒留给处置，规格 Q-42）。
      // 说明、优先级、判重键、置顶时刻不变。触发等人的回执序号也清（2026-11-30 T-0043）：新的一回从头数。
      const row = await ctx.transition(tx, task, {
        status: "queued",
        attempt,
        sandboxId: null,
        reason: "",
        dispatchedAt: null,
        finishedAt: null,
        dispatchStartedAt: null,
        dispatchFailures: 0,
        idleSince: null,
        receiptSeq: 0,
        conflictRounds: 0,
        mergeFailures: 0,
        waitingSeq: null,
        waitingReceiptSeq: null,
      });
      if (row === undefined) return undefined;
      await ctx.emit(
        tx,
        TASK_ENQUEUED,
        task.id,
        {
          taskId: task.id,
          projectId: task.projectId,
          priority: priorityOf(task.priority),
          attempt,
          source: task.source,
          dedupeKey: task.dedupeKey ?? "",
          actorId: caller.id,
        },
        traceId,
      );
      return row;
    });
    return updated === undefined ? reread(ctx, "retry", task) : { kind: "ok", task: updated };
  } catch (err: unknown) {
    // 2026-11-29 实现定下：它收场之后，同一判重键的另一条已经进了队列，重试会让两条在途的撞键——
    // 库拦下了（判重的唯一索引），按重试被拒回，判重键不变是规格 Q-42 定的，不替人改。
    if (isUniqueViolation(err)) {
      return {
        kind: "rejected",
        code: "not_retryable",
        detail: "同一判重键的另一条任务还没有收场，不能重试",
      };
    }
    throw err;
  }
}
