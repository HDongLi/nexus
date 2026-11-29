import { platformCaller, type CreateSandboxResult, type SandboxSnapshot } from "@nexus/sessions";
import { disposePending } from "./dispose.ts";
import { TASK_DISPATCHED, TASK_FAILED } from "./events.ts";
import { dispatchText } from "./prompts.ts";
import type { TaskRow } from "./repo.ts";
import { taskName, type QueueContext, type QueueTuning } from "./shared.ts";
import type { LogThrottle } from "./throttle.ts";

/**
 * 派发是跨拍的两段，不是一拍里等完（设计 05「派发」，规格 Q-17、Q-19、Q-20、Q-21）。
 * 为什么：状态机没有「在跑 → 排队」，而「代理 60 秒内没就绪」要任务回到排队，所以置在跑只能在就绪之后；
 * 一拍又不能为一个工程等 60 秒。
 *
 * 第一拍：备名 → 建沙盒 → 先记账 → 发话 → 拍内等就绪（至多 5 秒，真时间）。
 * 之后各拍只读快照：就绪就完成，停了或过了就绪窗就记一次没派成，还在拉起就留着。
 * 派发不成任务回排队：重试用上一次的沙盒，不重复建；连续 3 次置失败。人工重试才换新沙盒（规格 Q-42）。
 * 先记账后动手：崩在建沙盒和记账之间留下的是一个零提交的沙盒，人在会话页两下就能废弃；
 * 崩在记账和发话之间，下一拍按「会话停了」记一次没派成，再发一遍话。次序反过来才会把同一份任务说明发两遍。
 */

/** 派发不成时写进原因的那一步（设计 05「派发」的表；规格 Q-21「原因写明是哪一步」）。 */
export const DISPATCH_STEPS = {
  assistantUnavailable: "要用的助手现在用不了",
  sandboxNotCreated: "沙盒没有建起来",
  sandboxNameTaken: "沙盒没有建起来：名字被占了",
  textBlocked: "任务说明没有过安检",
  textNotDelivered: "任务说明没有投进去",
  agentNotUp: "代理没有起来",
  notReadyIn60s: "代理 60 秒内没有就绪",
} as const;

/** 还在拉起时任务留在排队的原因（接口上显示的是「排队」，设计 05「遗留」）。 */
export const WAITING_FOR_READY = "等代理就绪";

export type Readiness =
  | { kind: "ready" }
  | { kind: "pending" }
  | { kind: "failed"; reason: string };

/**
 * 只读快照判就绪（设计 05「派发」的后两行）：就绪是 running；停了看退出原因；还在拉起看过没过就绪窗。
 * 纯函数，单元测试表驱动。
 */
export function readinessOf(
  snap: SandboxSnapshot | undefined,
  dispatchStartedAt: Date,
  now: Date,
  tuning: Pick<QueueTuning, "readyWindowMs" | "readyGraceMs">,
): Readiness {
  if (snap === undefined || snap.session === undefined) {
    return { kind: "failed", reason: DISPATCH_STEPS.textNotDelivered };
  }
  const session = snap.session;
  if (session.status === "running") return { kind: "ready" };
  if (session.status === "stopped") {
    return {
      kind: "failed",
      reason:
        session.lastExitReason === "start_timeout"
          ? DISPATCH_STEPS.notReadyIn60s
          : DISPATCH_STEPS.agentNotUp,
    };
  }
  const windowMs = tuning.readyWindowMs + tuning.readyGraceMs;
  if (now.getTime() - dispatchStartedAt.getTime() > windowMs) {
    return { kind: "failed", reason: DISPATCH_STEPS.notReadyIn60s };
  }
  return { kind: "pending" };
}

type CreateOutcome =
  | { kind: "created"; sandboxId: string }
  | { kind: "failed"; step: string }
  | { kind: "stay"; reason: string };

/** 建沙盒这一步的结果；抛错记成 threw（底层原因已经进日志）。 */
type CreateAttempt = CreateSandboxResult | { kind: "threw" };

async function tryCreate(ctx: QueueContext, task: TaskRow, name: string): Promise<CreateAttempt> {
  try {
    // 助手用配置里的第一个（没人替平台点将，同「没点名就用第一个」）。创建人是空，拉起的动因是 queue（规格 Q-19）。
    return await ctx.deps.sessions.createSandbox(
      platformCaller(task.createdById ?? undefined),
      task.projectId,
      { task: name },
      undefined,
    );
  } catch (err: unknown) {
    // 底层原因进日志，任务上只写一句人话（规格 Q-06）。
    ctx.deps.log.error({ err, taskId: task.id, task: name }, "沙盒没有建起来");
    return { kind: "threw" };
  }
}

/** 配额满（规格 Q-20）：先把待处置的收一遍，再试一次；仍满就留在排队，原因写在等工位、几个在役、几个是队列自己的。 */
async function createSandboxStep(
  ctx: QueueContext,
  task: TaskRow,
  siblings: readonly TaskRow[],
  throttle: LogThrottle,
  tickId: string,
): Promise<CreateOutcome> {
  const name = taskName(task.id, task.attempt);
  let result = await tryCreate(ctx, task, name);
  if (result.kind === "quota_exceeded") {
    await disposePending(ctx, siblings, throttle, tickId);
    result = await tryCreate(ctx, task, name);
    if (result.kind === "quota_exceeded") {
      const views = await ctx.deps.sessions.listSandboxes(platformCaller(), task.projectId);
      // 已合入的不占位（A-45）：在役数的是没合入、没废弃的。
      const active = (views ?? []).filter((view) => view.row.mergedAt === null);
      const own = active.filter((view) =>
        siblings.some(
          (other) => other.sandboxId === view.row.id || other.disposeSandboxId === view.row.id,
        ),
      ).length;
      return {
        kind: "stay",
        reason: `在等工位：沙盒配额满了，${String(active.length)} 个在役，其中 ${String(own)} 个是队列自己的`,
      };
    }
  }
  switch (result.kind) {
    case "created":
      return { kind: "created", sandboxId: result.view.row.id };
    case "assistant_unavailable":
      return { kind: "failed", step: DISPATCH_STEPS.assistantUnavailable };
    // existing 而不是自己的：沙盒名撞了，按一步失败记。
    case "existing":
    case "name_taken":
      return { kind: "failed", step: DISPATCH_STEPS.sandboxNameTaken };
    default:
      return { kind: "failed", step: DISPATCH_STEPS.sandboxNotCreated };
  }
}

/** 没派成（规格 Q-21）：回排队，原因写明哪一步、第几次；满 3 次置失败并发事件，不满 3 次不发。 */
async function recordFailure(ctx: QueueContext, task: TaskRow, step: string): Promise<void> {
  const max = ctx.deps.tuning.dispatchFailuresMax;
  const failures = task.dispatchFailures + 1;
  const now = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    if (failures < max) {
      await ctx.transition(tx, task, {
        reason: `没有派成（第 ${String(failures)} 次）：${step}`,
        dispatchFailures: failures,
      });
      return;
    }
    const row = await ctx.transition(tx, task, {
      status: "failed",
      reason: `连续 ${String(max)} 次没有派成：${step}`,
      dispatchFailures: failures,
      finishedAt: now,
      // 已经建出来的沙盒待处置；一次都没建出来的没有这一项。
      ...(task.sandboxId === null ? {} : { disposeSandboxId: task.sandboxId }),
    });
    if (row === undefined) return;
    await ctx.emit(
      tx,
      TASK_FAILED,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId: task.sandboxId ?? "",
        cause: "dispatch",
      },
      undefined,
    );
  });
}

/** 留在排队，只换原因（不算派发失败，规格 Q-20 的配额、还在拉起）。 */
async function stayQueued(ctx: QueueContext, task: TaskRow, reason: string): Promise<void> {
  if (task.reason === reason) return;
  await ctx.transition(ctx.deps.db, task, { reason });
}

/** 完成（设计 05「派发」）：排队 → 在跑，记派发时刻，空闲从此刻起算，连败清零，发事件。 */
async function complete(ctx: QueueContext, task: TaskRow): Promise<void> {
  const now = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "running",
      dispatchedAt: now,
      reason: "",
      idleSince: now,
      dispatchFailures: 0,
    });
    if (row === undefined) return;
    await ctx.emit(
      tx,
      TASK_DISPATCHED,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId: task.sandboxId ?? "",
        attempt: task.attempt,
      },
      undefined,
    );
  });
}

/** 真时间的一小会儿（同会话模块 awaitExit 的写法：不吊住进程）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/** 拍内等就绪：每 readyPollMs 读一次快照，至多 budgetMs；就绪就完成，停了记没派成，还在拉起就留着。 */
async function awaitReadiness(ctx: QueueContext, task: TaskRow, budgetMs: number): Promise<void> {
  const startedAt = task.dispatchStartedAt ?? ctx.now();
  const deadline = performance.now() + budgetMs;
  for (;;) {
    const snap =
      task.sandboxId === null ? undefined : await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
    const verdict = readinessOf(snap, startedAt, ctx.now(), ctx.deps.tuning);
    if (verdict.kind === "ready") return complete(ctx, task);
    if (verdict.kind === "failed") return recordFailure(ctx, task, verdict.reason);
    if (performance.now() >= deadline) return stayQueued(ctx, task, WAITING_FOR_READY);
    await sleep(ctx.deps.tuning.readyPollMs);
  }
}

/** 之后各拍：只读快照（一拍只读库，规格 Q-46）。 */
async function watchReadiness(ctx: QueueContext, task: TaskRow): Promise<void> {
  const startedAt = task.dispatchStartedAt ?? ctx.now();
  const snap =
    task.sandboxId === null ? undefined : await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
  const verdict = readinessOf(snap, startedAt, ctx.now(), ctx.deps.tuning);
  if (verdict.kind === "ready") return complete(ctx, task);
  if (verdict.kind === "failed") return recordFailure(ctx, task, verdict.reason);
  return stayQueued(ctx, task, WAITING_FOR_READY);
}

export async function dispatch(
  ctx: QueueContext,
  task: TaskRow,
  siblings: readonly TaskRow[],
  throttle: LogThrottle,
  tickId: string,
): Promise<void> {
  if (task.dispatchStartedAt !== null) return watchReadiness(ctx, task);
  let sandboxId = task.sandboxId;
  if (sandboxId === null) {
    const outcome = await createSandboxStep(ctx, task, siblings, throttle, tickId);
    if (outcome.kind === "failed") return recordFailure(ctx, task, outcome.step);
    if (outcome.kind === "stay") return stayQueued(ctx, task, outcome.reason);
    sandboxId = outcome.sandboxId;
  }
  // 先记账：沙盒编号、发话时刻、发话前快照里的最大回执序号（规格 Q-33 只认之后的回执）。
  const before = await ctx.deps.sessions.sandboxSnapshot(sandboxId);
  if (before === undefined) return recordFailure(ctx, task, DISPATCH_STEPS.sandboxNotCreated);
  const now = ctx.now();
  const recorded = await ctx.transition(ctx.deps.db, task, {
    sandboxId,
    dispatchStartedAt: now,
    receiptSeq: before.lastReceiptSeq,
    reason: "",
  });
  // 对不上现状（这一拍里被人取消了）：跳过。
  if (recorded === undefined) return;

  // 发话：平台的说明在前，任务说明原样在后；发送人是入队的账号，平台自己入队的是空（规格 Q-17）。
  const sent = await ctx.deps.sessions
    .sendMessage(
      platformCaller(task.createdById ?? undefined),
      task.projectId,
      before.sandbox.sessionId,
      { text: dispatchText(task.text) },
      undefined,
    )
    .catch((err: unknown) => {
      ctx.deps.log.error({ err, taskId: task.id }, "任务说明没有投进去");
      return undefined;
    });
  if (sent === undefined) return recordFailure(ctx, recorded, DISPATCH_STEPS.textNotDelivered);
  if (sent.kind === "blocked") return recordFailure(ctx, recorded, DISPATCH_STEPS.textBlocked);
  if (sent.kind !== "ok") return recordFailure(ctx, recorded, DISPATCH_STEPS.textNotDelivered);
  const after = await ctx.deps.sessions.sandboxSnapshot(sandboxId);
  if (after?.session === undefined)
    return recordFailure(ctx, recorded, DISPATCH_STEPS.textNotDelivered);
  return awaitReadiness(ctx, recorded, ctx.deps.tuning.readyWaitMs);
}
