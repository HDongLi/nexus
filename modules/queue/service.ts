import {
  cancel,
  cancelQueued,
  pin,
  resume,
  retry,
  type ActionResult,
  type CancelQueuedResult,
} from "./actions.ts";
import type { Dispatcher } from "@nexus/timers";
import {
  enqueueCore,
  validateEnqueue,
  type EnqueueOutcome,
  type EnqueueResult,
} from "./enqueue.ts";
import { orderForList } from "./order.ts";
import { reconcileAtBoot } from "./reconcile.ts";
import type { TaskRow } from "./repo.ts";
import type { Caller, QueueContext, QueueQueuedFacts, QueueTaskFacts } from "./shared.ts";
import { toQueuedFacts, toTaskFacts } from "./shared.ts";

/**
 * 队列模块的门面（设计 05「文件怎么分」）：两扇门的入队、清单、读单条、四个动作、对账、跑一拍、关停。
 * 只做分派；业务规则在 enqueue / actions / reconcile 和派发器那几个文件里。
 * 这一行到 300 行是上限，超了就拆，不调限额（铁律 8）。
 */

/** 路由那扇门的入参（请求体的形状校验过之后）。 */
export interface EnqueueInput {
  text: string;
  priority?: string | undefined;
  dedupeKey?: string | undefined;
  sourceSessionId?: string | undefined;
}

/** 平台内那扇门的入参（规格 Q-10）：优先级必须给，来源是模块名，触发人有人就给。 */
export interface EnqueueInternalInput {
  projectId: string;
  text: string;
  priority: string;
  source: string;
  dedupeKey?: string | undefined;
  sourceSessionId?: string | undefined;
  createdById?: string | undefined;
  traceId?: string | undefined;
}

export interface QueueService {
  /** 路由那扇门：来源 api，触发人是调用者，优先级不给是 normal（规格 Q-10）。看不见的工程回 not_found。 */
  enqueue(
    caller: Caller,
    projectId: string,
    input: EnqueueInput,
    traceId?: string | undefined,
  ): Promise<EnqueueOutcome | { kind: "not_found" } | { kind: "source_session_invalid" }>;
  /** 平台内那扇门：队列出口上的入队用例（规格 Q-10、Q-11）。入参不合回 invalid，任务数不变。 */
  enqueueInternal(input: EnqueueInternalInput): Promise<EnqueueResult>;
  /** 清单不翻页：没收场的全部在前，其后最近收场的若干条（规格「路由与总则」）。看不见回 undefined。 */
  list(caller: Caller, projectId: string): Promise<TaskRow[] | undefined>;
  get(caller: Caller, projectId: string, taskId: string): Promise<TaskRow | undefined>;
  cancel(
    caller: Caller,
    projectId: string,
    taskId: string,
    traceId?: string | undefined,
  ): Promise<ActionResult>;
  pin(
    caller: Caller,
    projectId: string,
    taskId: string,
    traceId?: string | undefined,
  ): Promise<ActionResult>;
  resume(
    caller: Caller,
    projectId: string,
    taskId: string,
    traceId?: string | undefined,
  ): Promise<ActionResult>;
  retry(
    caller: Caller,
    projectId: string,
    taskId: string,
    traceId?: string | undefined,
  ): Promise<ActionResult>;
  /** 启动对账（规格 Q-48）：库里在跑的逐条置等人。回对了几条。 */
  reconcileAtBoot(): Promise<number>;
  /**
   * 删除工程前的一句只读查询（2026-12-02，设计 08 待裁点 3，编排者采纳）：这个工程有几个没收场的任务
   * （排队、在跑、等人）。只读库、不调会话模块、不判可见性——问的人是工程模块（工程规格 P-40 的 d）。
   */
  projectDeletionCheck(projectId: string): Promise<{ openTasks: number }>;
  /**
   * 一条任务此刻的事实（2026-12-03 T-0093，设计 11「模块边界」）：只读库、不判可见性、不调会话模块——
   * 问的人是别的模块（意见模块写完看一眼、启动对账），同 projectDeletionCheck 的口径。不新增 SQL：findById 上包一层。
   * 找不到回 undefined。
   */
  taskFactsOf(taskId: string): Promise<QueueTaskFacts | undefined>;
  /**
   * 某个来源的、还在排队的任务（2026-12-03 T-0093 审查的观察 b，编排者定）：只读库、不判可见性、不调会话模块——
   * 问的人是别的模块（意见模块启动对账：找没有意见指着的任务），同 taskFactsOf 的口径。不新增 SQL：listInStatus 上包一层。
   * 按入队先后。事实七样之外多带尝试次数（attempt）：调用方靠它认出人在队列页重试过的任务（复核留的，编排者定）。
   */
  queuedOfSource(source: string): Promise<QueueQueuedFacts[]>;
  /**
   * 平台取消一条还在排队的任务（同上，观察 a、b）：没有触发人——操作者记入队的人，原因（调用方给的一句人话）写进任务；
   * 不看可见性；在途的（在跑、等人）和已收场的不动；入队时没记触发人的不取消。
   */
  cancelQueued(taskId: string, reason: string): Promise<CancelQueuedResult>;
  /** 跑一拍（测试与组合根用，不等定时器醒）。 */
  tick(): Promise<void>;
  /** 叫醒一拍（规格 Q-45 的四个入口都从这里走）。 */
  wake(): void;
  /** 平台关停：清定时器，等在跑的那一拍（规格 Q-47）。不改任何任务的状态。 */
  shutdown(): Promise<void>;
}

export function createQueueService(ctx: QueueContext, dispatcher: Dispatcher): QueueService {
  const { db, repo } = ctx.deps;
  /** 动作成了、又要叫醒一拍的（规格 Q-45）：继续、重试总是；取消只在它留下待处置的沙盒时。 */
  const afterAction = (result: ActionResult, wakes: boolean): ActionResult => {
    if (result.kind === "ok" && wakes) dispatcher.wake();
    return result;
  };
  return {
    async enqueue(caller, projectId, input, traceId) {
      if (!(await ctx.deps.canSeeProject(caller, projectId))) return { kind: "not_found" };
      if (
        input.sourceSessionId !== undefined &&
        !(await ctx.deps.sessions.isTalkSessionOfProject(projectId, input.sourceSessionId))
      ) {
        return { kind: "source_session_invalid" };
      }
      const result = await enqueueCore(ctx, {
        projectId,
        text: input.text,
        priority: input.priority ?? "normal",
        source: "api",
        ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
        ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
        createdById: caller.id,
        traceId,
      });
      // 入队叫醒一拍：空着的队列不用等到下一个 10 秒（规格 Q-34、Q-45）。
      if (result.kind === "created") dispatcher.wake();
      return result;
    },
    async enqueueInternal(input) {
      const invalid = validateEnqueue(input);
      if (invalid !== undefined) return { kind: "invalid", reason: invalid };
      if (
        input.sourceSessionId !== undefined &&
        !(await ctx.deps.sessions.isTalkSessionOfProject(input.projectId, input.sourceSessionId))
      ) {
        return { kind: "invalid", reason: "关联的讨论会话不存在或不属于该工程" };
      }
      const result = await enqueueCore(ctx, input);
      if (result.kind === "created") dispatcher.wake();
      return result;
    },
    async list(caller, projectId) {
      if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
      const open = await repo.listOpenOfProject(db, projectId);
      const closed = await repo.listClosedOfProject(db, projectId, ctx.deps.tuning.closedLimit);
      return orderForList(open, closed);
    },
    async get(caller, projectId, taskId) {
      if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
      const task = await repo.findById(db, taskId);
      return task !== undefined && task.projectId === projectId ? task : undefined;
    },
    async cancel(caller, projectId, taskId, traceId) {
      const result = await cancel(ctx, caller, projectId, taskId, traceId);
      // 取消了一条带沙盒的任务：它的沙盒要下一拍处置，没有未收场的任务时不会有定时器，不叫醒就没人收。
      return afterAction(
        result,
        result.kind === "ok" &&
          result.task.disposeSandboxId !== null &&
          result.task.disposedAt === null,
      );
    },
    pin: (caller, projectId, taskId, traceId) => pin(ctx, caller, projectId, taskId, traceId),
    async resume(caller, projectId, taskId, traceId) {
      return afterAction(await resume(ctx, caller, projectId, taskId, traceId), true);
    },
    async retry(caller, projectId, taskId, traceId) {
      return afterAction(await retry(ctx, caller, projectId, taskId, traceId), true);
    },
    reconcileAtBoot: () => reconcileAtBoot(ctx),
    async projectDeletionCheck(projectId) {
      return { openTasks: await repo.countOpenOfProject(db, projectId) };
    },
    async taskFactsOf(taskId) {
      const row = await repo.findById(db, taskId);
      return row === undefined ? undefined : toTaskFacts(row);
    },
    async queuedOfSource(source) {
      const rows = await repo.listInStatus(db, ["queued"]);
      return rows.filter((row) => row.source === source).map(toQueuedFacts);
    },
    cancelQueued: (taskId, reason) => cancelQueued(ctx, taskId, reason),
    tick: () => dispatcher.runTick(),
    wake: () => dispatcher.wake(),
    shutdown: () => dispatcher.shutdown(),
  };
}
