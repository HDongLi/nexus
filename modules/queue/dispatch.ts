import { platformCaller, type CreateSandboxResult, type SandboxSnapshot } from "@nexus/sessions";
import { disposePending } from "./dispose.ts";
import { TASK_DISPATCHED, TASK_FAILED } from "./events.ts";
import { isOpenStatus } from "./order.ts";
import { dispatchText } from "./prompts.ts";
import type { TaskRow } from "./repo.ts";
import { taskName, type QueueContext, type QueueTuning } from "./shared.ts";
import type { LogThrottle } from "@nexus/timers";

/**
 * 派发是跨拍的两段，不是一拍里等完（设计 05「派发」，规格 Q-17、Q-19、Q-20、Q-21）。
 * 为什么：状态机没有「在跑 → 排队」，而「代理 60 秒内没就绪」要任务回到排队，所以置在跑只能在就绪之后；
 * 一拍又不能为一个工程等 60 秒。
 *
 * 一次派发尝试从「先记账」（写 dispatchStartedAt）起，到三种结局之一止（2026-11-30 T-0041，审查 D-01、D-02）：
 *   就绪 → 置在跑（完成）；还在拉起 → 留在排队等就绪（这次尝试还在途，之后各拍只读快照）；
 *   没成 → 记一次失败，同时清掉 dispatchStartedAt。
 * 在途标记非空，当且仅当「说明确实发出去了、还在等就绪」——任务不会在说明发出去之前置在跑
 * （原先发话失败只记失败、不清标记，下一拍读到会话 running 就置了在跑，代理手里却没有任务说明）。
 * 标记清了，下一拍对同一个沙盒从「先记账」起重走一遍（再记账 → 发话 → 拍内等就绪）：
 * 「连续 3 次没有派成」数的从此是真尝试，不是三拍看到同一个失败。
 * 重走的时候：说明没投进去、代理退出了，发消息自己把会话拉起来；会话还卡在启动中（过了就绪窗那种）先强停再发，
 * 免得新说明排在一个起不来的进程后面——代价是上一份代理没来得及处理的说明留在轨迹里，任务说明会出现两遍；
 * 沙盒用不了了（读不出来、已被废弃或合入）连 sandboxId 一起清，下一拍重新建。
 * 自动重试重用上一次的沙盒；人工重试才换新沙盒（规格 Q-42）。
 * 建沙盒不成在「先记账」之前：没有在途标记可清，一样记一次没派成。
 * 先记账后动手。取消抢在记账之前（记账对不上现状）：建出来的沙盒记到任务的待处置上，下一拍收（审查 D-06）；
 * 进程崩在建沙盒和记账之间留下的零提交沙盒没有人指着，收不到，不在其内（规格 Q-37）。
 * 崩在记账和发话之间：下一拍读到会话是停的，记一次没派成，再发一遍话。
 */

/** 派发不成时写进原因的那一步（设计 05「派发」的表；规格 Q-21「原因写明是哪一步」）。 */
export const DISPATCH_STEPS = {
  assistantUnavailable: "要用的助手现在用不了",
  sandboxNotCreated: "沙盒没有建起来",
  sandboxNameTaken: "沙盒没有建起来：名字被占了",
  /** 建好之后用不了了：读不出来，或者被人废弃、合入了（T-0041）。 */
  sandboxGone: "沙盒不在了",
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
  | { kind: "failed"; reason: string }
  /** 沙盒用不了了：记一次没派成、清掉沙盒编号，下一拍重新建。 */
  | { kind: "gone"; reason: string };

/** 沙盒还用不用得了：读得出来，没废弃，没合入（会话模块不再往收场了的沙盒里起进程，A-54）。 */
function sandboxUsable(snap: SandboxSnapshot | undefined): snap is SandboxSnapshot {
  return snap !== undefined && snap.sandbox.discardedAt === null && snap.sandbox.mergedAt === null;
}

/**
 * 只读快照判就绪（设计 05「派发」的后两行）：沙盒用不了了的先挑出来；就绪是 running；
 * 停了看退出原因；还在拉起看过没过就绪窗。纯函数，单元测试表驱动。
 */
export function readinessOf(
  snap: SandboxSnapshot | undefined,
  dispatchStartedAt: Date,
  now: Date,
  tuning: Pick<QueueTuning, "readyWindowMs" | "readyGraceMs">,
): Readiness {
  if (!sandboxUsable(snap) || snap.session === undefined) {
    return { kind: "gone", reason: DISPATCH_STEPS.sandboxGone };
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
      {
        task: name,
        ...(task.sourceSessionId === null || task.sourceSessionId === undefined
          ? {}
          : { sourceSessionId: task.sourceSessionId }),
      },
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

/**
 * 没派成（规格 Q-21）：回排队，原因写明哪一步、第几次；满 3 次置失败并发事件，不满 3 次不发。
 * 记失败的同时清掉在途标记（T-0041）：下一拍从「先记账」起重走，才是真重试。
 * 沙盒用不了了的连 sandboxId 一起清，下一拍重新建；置失败时也就没有沙盒要处置。
 */
async function recordFailure(
  ctx: QueueContext,
  task: TaskRow,
  step: string,
  sandboxGone = false,
): Promise<void> {
  const max = ctx.deps.tuning.dispatchFailuresMax;
  const failures = task.dispatchFailures + 1;
  const now = ctx.now();
  const kept = sandboxGone ? null : task.sandboxId;
  const release = { dispatchStartedAt: null, ...(sandboxGone ? { sandboxId: null } : {}) };
  const row = await ctx.deps.db.transaction(async (tx) => {
    if (failures < max) {
      await ctx.transition(tx, task, {
        reason: `没有派成（第 ${String(failures)} 次）：${step}`,
        dispatchFailures: failures,
        ...release,
      });
      return;
    }
    const row = await ctx.transition(tx, task, {
      status: "failed",
      reason: `连续 ${String(max)} 次没有派成：${step}`,
      dispatchFailures: failures,
      finishedAt: now,
      ...release,
      // 已经建出来的沙盒待处置；一次都没建出来的、用不了了的没有这一项。
      ...(kept === null ? {} : { disposeSandboxId: kept }),
    });
    if (row === undefined) return;
    await ctx.emit(
      tx,
      TASK_FAILED,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId: kept ?? "",
        cause: "dispatch",
      },
      undefined,
    );
    return row;
  });
  // 满了那一次才算收场（2026-12-03 T-0093，设计 11）：事务提交之后叫一声接了回调的模块；没满的那一支 row 是空的，不叫。
  if (row !== undefined) await ctx.notifySettled(row);
}

/**
 * 记账对不上现状：这几毫秒里任务被人收场了（取消是走得通的唯一一条）。重读一行——
 * 取消那一侧看到的任务还没记下沙盒编号，这次建出来的沙盒就没人指着了：记到它的待处置上，下一拍的 ⓪ 收它（审查 D-06）。
 * 只补取消竞争这一种；崩在建沙盒和记账之间留下的沙盒收不收得到，是规格 Q-37 的事。
 */
async function claimForDispose(ctx: QueueContext, task: TaskRow, sandboxId: string): Promise<void> {
  const fresh = await ctx.deps.repo.findById(ctx.deps.db, task.id);
  if (fresh === undefined || isOpenStatus(fresh.status)) return;
  if (fresh.sandboxId !== null || fresh.disposeSandboxId !== null) return;
  await ctx.transition(ctx.deps.db, fresh, { disposeSandboxId: sandboxId });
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

/** 按快照办：就绪完成；没成记一次失败（沙盒用不了了的连编号一起清）；还在拉起留着。 */
async function actOn(ctx: QueueContext, task: TaskRow, verdict: Readiness): Promise<void> {
  if (verdict.kind === "ready") return complete(ctx, task);
  if (verdict.kind === "gone") return recordFailure(ctx, task, verdict.reason, true);
  if (verdict.kind === "failed") return recordFailure(ctx, task, verdict.reason);
  return stayQueued(ctx, task, WAITING_FOR_READY);
}

/** 拍内等就绪：每 readyPollMs 读一次快照，至多 budgetMs；就绪就完成，停了记没派成，还在拉起就留着。 */
async function awaitReadiness(ctx: QueueContext, task: TaskRow, budgetMs: number): Promise<void> {
  const startedAt = task.dispatchStartedAt ?? ctx.now();
  const deadline = performance.now() + budgetMs;
  for (;;) {
    const snap =
      task.sandboxId === null ? undefined : await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
    const verdict = readinessOf(snap, startedAt, ctx.now(), ctx.deps.tuning);
    if (verdict.kind !== "pending") return actOn(ctx, task, verdict);
    if (performance.now() >= deadline) return stayQueued(ctx, task, WAITING_FOR_READY);
    await sleep(ctx.deps.tuning.readyPollMs);
  }
}

/** 之后各拍（尝试还在途）：只读快照（一拍只读库，规格 Q-46）。 */
async function watchReadiness(ctx: QueueContext, task: TaskRow): Promise<void> {
  const startedAt = task.dispatchStartedAt ?? ctx.now();
  const snap =
    task.sandboxId === null ? undefined : await ctx.deps.sessions.sandboxSnapshot(task.sandboxId);
  return actOn(ctx, task, readinessOf(snap, startedAt, ctx.now(), ctx.deps.tuning));
}

export async function dispatch(
  ctx: QueueContext,
  task: TaskRow,
  siblings: readonly TaskRow[],
  throttle: LogThrottle,
  tickId: string,
): Promise<void> {
  // 派发在途：上一拍说明已经发出去了，这次尝试还没等到结局。
  if (task.dispatchStartedAt !== null) return watchReadiness(ctx, task);
  let sandboxId = task.sandboxId;
  if (sandboxId === null) {
    const outcome = await createSandboxStep(ctx, task, siblings, throttle, tickId);
    if (outcome.kind === "failed") return recordFailure(ctx, task, outcome.step);
    if (outcome.kind === "stay") return stayQueued(ctx, task, outcome.reason);
    sandboxId = outcome.sandboxId;
  }
  const before = await ctx.deps.sessions.sandboxSnapshot(sandboxId);
  if (!sandboxUsable(before) || before.session === undefined) {
    return recordFailure(ctx, task, DISPATCH_STEPS.sandboxGone, true);
  }
  // 重走（上一次尝试没成、沙盒还在）：会话还卡在启动中的先强停，新说明才不会排在一个起不来的进程后面。
  // 停会话在记账之前——停不成这一拍就什么都不记，下一拍从头再来，不会留下「记了账没发话」的尝试。
  if (task.sandboxId !== null && before.session.status === "starting") {
    await ctx.deps.sessions.stopSession(
      platformCaller(task.createdById ?? undefined),
      task.projectId,
      before.sandbox.sessionId,
      undefined,
    );
  }
  // 先记账：沙盒编号、发话时刻、发话前快照里的最大回执序号（规格 Q-33 只认之后的回执）。
  const now = ctx.now();
  const recorded = await ctx.transition(ctx.deps.db, task, {
    sandboxId,
    dispatchStartedAt: now,
    receiptSeq: before.lastReceiptSeq,
    reason: "",
  });
  // 对不上现状（这一拍里被人收场了）。
  if (recorded === undefined) return claimForDispose(ctx, task, sandboxId);

  // 发话：平台的说明在前，任务说明原样在后；发送人是入队的账号，平台自己入队的是空（规格 Q-17）。
  // 会话没在跑的发消息自己拉起来；拉不起来它也回 ok、留一条没送达的系统条目，拍内等就绪头一次读快照就读到会话是停的。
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
  if (sent === undefined || (sent.kind !== "ok" && sent.kind !== "blocked")) {
    return recordFailure(ctx, recorded, DISPATCH_STEPS.textNotDelivered);
  }
  if (sent.kind === "blocked") return recordFailure(ctx, recorded, DISPATCH_STEPS.textBlocked);
  return awaitReadiness(ctx, recorded, ctx.deps.tuning.readyWaitMs);
}
