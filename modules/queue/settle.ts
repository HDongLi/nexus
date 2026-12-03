import { platformCaller, type SandboxSnapshot } from "@nexus/sessions";
import { TASK_DONE, TASK_FAILED, TASK_RESUMED, TASK_WAITING, type DoneOutcome } from "./events.ts";
import type { TaskRow } from "./repo.ts";
import type { QueueContext } from "./shared.ts";
import { statusOf } from "./transitions.ts";
import {
  REASONS,
  conflictExhausted,
  conflictRound,
  cursorBeforeReply,
  mergeFailed,
  mergeFailedExhausted,
  onNoReceipt,
  resumeOnReply,
  toWaiting,
} from "./waiting.ts";

/**
 * 收尾状态机（设计 05「完成检测与收尾」那张「看到什么 → 做什么 → 变什么」的表；规格 Q-23 到 Q-33）。
 * 完成检测只认回执：时间只用来发现「它停了」，不用来断定「它做完了」。
 * 自上往下，一行处理完这一条任务这一拍就停；每一步都是「调会话模块的用例在事务外，改状态和发事件在同一个事务里」。
 * 全程只读库，只有合入那一步（mergeSandbox）碰 git（规格 Q-46）；转等人和空闲的半边在 waiting.ts。
 */

export async function settle(ctx: QueueContext, task: TaskRow): Promise<void> {
  const status = statusOf(task.status);
  if (status !== "running" && status !== "waiting") return;
  if (task.sandboxId === null) {
    ctx.deps.log.warn({ taskId: task.id, status }, "在跑或等人的任务没有沙盒，这一拍跳过");
    return;
  }
  const snap = await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
  if (snap === undefined) return;
  const now = ctx.now();

  // 沙盒已被合入：什么都不调，会话模块合入时已经收回（A-54）。在跑或等人都置完成。
  if (snap.sandbox.mergedAt !== null) return finishByPersonMerge(ctx, task, snap, now);
  // 沙盒已被废弃：什么都不调，等人（已经等人的不动）。
  if (snap.sandbox.discardedAt !== null) {
    if (status === "running") {
      await toWaiting(ctx, task, snap, { cause: "stopped", reason: REASONS.sandboxDiscarded });
    }
    return;
  }

  // 等人的任务：会话里有人回了话、代理重新开工，才回到在跑（规格 Q-32）；不满足就这一拍什么都不动。
  // 等人的任务不处理新回执：状态机里等人只有「人合了它的沙盒」一条通往完成，没有通往失败的路。
  let current = task;
  if (status === "waiting") {
    const resumed = await resumeOnReply(ctx, current, snap, now);
    if (resumed === undefined) return;
    current = resumed;
  }
  await processReceipts(ctx, current, snap, now);
}

/**
 * 按序号升序逐份处理新回执：一份把任务收走（完成、失败）就停，转等人也停（设计 05「读回执」）。
 * 「回执到了、人早已回过话、代理早已开工」的那一份不进等人（下面那段）：任务一直在跑，也就没有「触发等人的回执」。
 */
async function processReceipts(
  ctx: QueueContext,
  task: TaskRow,
  snap: SandboxSnapshot,
  now: Date,
): Promise<void> {
  const receipts = await ctx.deps.sessions.sessionReceipts(
    snap.sandbox.sessionId,
    task.receiptSeq,
    ctx.deps.tuning.receiptBatch,
  );
  let current = task;
  let index = 0;
  while (index < receipts.length) {
    const receipt = receipts[index];
    if (receipt === undefined) break;
    if (receipt.status === "done") return onDone(ctx, current, snap, receipt.seq, now);
    if (receipt.status === "failed") return onReportedFailure(ctx, current, receipt.seq, now);
    // blocked：回执到达之前人已经回过话、代理已经开工的，不进等人（编排者 2026-11-29 裁决 10）。
    const session = snap.session;
    const reply = session?.lastHumanEntry ?? null;
    if (
      session !== undefined &&
      reply !== null &&
      reply.at > receipt.at &&
      session.lastAgentEntrySeq > reply.seq
    ) {
      const cursor = cursorBeforeReply(receipts, reply.at) ?? receipt.seq;
      const row = await ctx.deps.db.transaction(async (tx) => {
        const updated = await ctx.transition(tx, current, { receiptSeq: cursor });
        if (updated === undefined) return undefined;
        // 先 waiting / blocked，紧接着 resumed / message（设计 05 那张表）。
        await ctx.emit(
          tx,
          TASK_WAITING,
          task.id,
          {
            taskId: task.id,
            projectId: task.projectId,
            sandboxId: task.sandboxId ?? "",
            cause: "blocked",
            receiptSeq: receipt.seq,
          },
          undefined,
        );
        await ctx.emit(
          tx,
          TASK_RESUMED,
          task.id,
          {
            taskId: task.id,
            projectId: task.projectId,
            cause: "message",
            actorId: reply.senderId,
          },
          undefined,
        );
        return updated;
      });
      if (row === undefined) return;
      current = row;
      const next = receipts.findIndex((other) => other.seq > cursor);
      if (next < 0) break;
      index = next;
      continue;
    }
    // 这一笔同时把这份回执的序号记到任务行上（waiting_receipt_seq，2026-11-30 T-0043）：页面按它只取这一份来列要裁决的事。
    await toWaiting(ctx, current, snap, {
      cause: "blocked",
      reason: REASONS.blocked,
      receiptSeq: receipt.seq,
    });
    return;
  }
  // 没有新回执消费掉这条任务：看它停了没、空了多久。
  await onNoReceipt(ctx, current, snap, now);
}

/** done 回执、会话不在处理：调会话模块的合入，按四种结果办（规格 Q-24、Q-27）。 */
async function onDone(
  ctx: QueueContext,
  task: TaskRow,
  snap: SandboxSnapshot,
  receiptSeq: number,
  now: Date,
): Promise<void> {
  // 回执到了而会话仍在处理：等它停下，游标不动（规格 Q-23）。
  if (snap.session?.working === true) return;
  const sandboxId = task.sandboxId ?? "";
  const result = await ctx.deps.sessions.mergeSandbox(
    platformCaller(),
    task.projectId,
    sandboxId,
    undefined,
  );
  // 在忙：下一拍再看，游标不动。
  if (result.kind === "busy") return;
  if (result.kind === "ok") {
    // 合入成功后沙盒由会话模块收回，队列不再做别的：直接记处置完毕。
    return closeDone(
      ctx,
      task,
      {
        outcome: "merged",
        mergeCommit: result.view.row.mergeCommit ?? "",
        reason: REASONS.merged,
        receiptSeq,
        disposed: true,
      },
      now,
    );
  }
  if (result.kind === "nothing_to_merge") {
    // 通知类的任务本来就没有改动：正当的结局。沙盒待处置，同一拍的 ② 或下一拍废弃。
    return closeDone(
      ctx,
      task,
      {
        outcome: "no_changes",
        mergeCommit: "",
        reason: REASONS.noChanges,
        receiptSeq,
        disposed: false,
      },
      now,
    );
  }
  const { tuning } = ctx.deps;
  if (result.kind === "conflict") {
    // 会话模块已经把解冲突的指令派给沙盒的代理（A-52）：留在在跑，等它再交一份 done。
    // 满 5 轮才转等人，沙盒留着（规格 Q-27）。
    const rounds = task.conflictRounds + 1;
    if (rounds >= tuning.conflictRounds) {
      await toWaiting(ctx, task, snap, {
        cause: "conflict",
        reason: conflictExhausted(rounds),
        receiptSeq,
        conflictRounds: rounds,
      });
      return;
    }
    await ctx.deps.db.transaction((tx) =>
      ctx.transition(tx, task, {
        reason: conflictRound(rounds),
        conflictRounds: rounds,
        receiptSeq,
      }),
    );
    return;
  }
  // merge_failed（不是冲突）：留在在跑，下一拍重试，游标不动；连续 3 次置等人（规格 Q-24）。
  const failures = task.mergeFailures + 1;
  if (failures >= tuning.mergeFailuresMax) {
    await toWaiting(ctx, task, snap, {
      cause: "stalled",
      reason: mergeFailedExhausted(failures),
      receiptSeq,
      mergeFailures: failures,
    });
    return;
  }
  await ctx.deps.db.transaction((tx) =>
    ctx.transition(tx, task, { reason: mergeFailed(failures), mergeFailures: failures }),
  );
}

interface DoneSpec {
  outcome: DoneOutcome;
  mergeCommit: string;
  reason: string;
  receiptSeq: number;
  /** 合入成功的沙盒已由会话模块收回：记处置完毕；否则记为待处置。 */
  disposed: boolean;
}

async function closeDone(
  ctx: QueueContext,
  task: TaskRow,
  spec: DoneSpec,
  now: Date,
): Promise<void> {
  const sandboxId = task.sandboxId ?? "";
  const row = await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "done",
      reason: spec.reason,
      mergeCommit: spec.mergeCommit === "" ? null : spec.mergeCommit,
      receiptSeq: spec.receiptSeq,
      finishedAt: now,
      disposeSandboxId: sandboxId,
      ...(spec.disposed ? { disposedAt: now } : {}),
    });
    if (row === undefined) return;
    await ctx.emit(
      tx,
      TASK_DONE,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId,
        outcome: spec.outcome,
        mergeCommit: spec.mergeCommit,
        receiptSeq: spec.receiptSeq,
      },
      undefined,
    );
    return row;
  });
  // 收场的事务提交之后叫一声接了回调的模块（2026-12-03 T-0093，设计 11）；这一步没成（row 空）就不叫。
  if (row !== undefined) await ctx.notifySettled(row);
}

/** 人在会话页合入了它的沙盒：不管它当时在跑还是在等人，任务都置完成（规格 Q-24）。 */
async function finishByPersonMerge(
  ctx: QueueContext,
  task: TaskRow,
  snap: SandboxSnapshot,
  now: Date,
): Promise<void> {
  const mergeCommit = snap.sandbox.mergeCommit ?? "";
  const sandboxId = task.sandboxId ?? "";
  const row = await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "done",
      reason: REASONS.mergedByPerson,
      mergeCommit: snap.sandbox.mergeCommit,
      finishedAt: now,
      disposeSandboxId: sandboxId,
      disposedAt: now,
    });
    if (row === undefined) return;
    await ctx.emit(
      tx,
      TASK_DONE,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId,
        outcome: "merged_by_person",
        mergeCommit,
        // 人合的带合入的人（规格 Q-24 的事件表）。
        ...(snap.sandbox.mergedById === null ? {} : { actorId: snap.sandbox.mergedById }),
      },
      undefined,
    );
    return row;
  });
  // 收场的事务提交之后叫一声接了回调的模块（2026-12-03 T-0093，设计 11）；这一步没成（row 空）就不叫。
  if (row !== undefined) await ctx.notifySettled(row);
}

/** 代理报失败（规格 Q-26）：什么都不调，沙盒待处置，记下回执的序号。 */
async function onReportedFailure(
  ctx: QueueContext,
  task: TaskRow,
  receiptSeq: number,
  now: Date,
): Promise<void> {
  const sandboxId = task.sandboxId ?? "";
  const row = await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "failed",
      reason: REASONS.failedReported,
      receiptSeq,
      finishedAt: now,
      disposeSandboxId: sandboxId,
    });
    if (row === undefined) return;
    await ctx.emit(
      tx,
      TASK_FAILED,
      task.id,
      { taskId: task.id, projectId: task.projectId, sandboxId, cause: "reported", receiptSeq },
      undefined,
    );
    return row;
  });
  // 收场的事务提交之后叫一声接了回调的模块（2026-12-03 T-0093，设计 11）；这一步没成（row 空）就不叫。
  if (row !== undefined) await ctx.notifySettled(row);
}
