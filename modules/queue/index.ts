import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import type { ActionRejection, ActionResult } from "./actions.ts";
import { priorityOf } from "./order.ts";
import { queueErrorCodes } from "./codes.ts";
import { createDispatcher, type Dispatcher } from "@nexus/timers";
import { runTick } from "./dispatcher.ts";
import type { TaskRow } from "./repo.ts";
import {
  cancelTaskRoute,
  enqueueTaskRoute,
  getTaskRoute,
  listQueueTasksRoute,
  pinTaskRoute,
  resumeTaskRoute,
  retryTaskRoute,
} from "./routes.ts";
import {
  createQueueContext,
  isoOrNull,
  resolveQueueDeps,
  type Caller,
  type QueueDeps,
} from "./shared.ts";
import { createQueueService, type QueueService } from "./service.ts";
import { statusOf } from "./transitions.ts";
import { createLogThrottle } from "@nexus/timers";

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。看不见和不存在回同一句话、同一个码（规格 Q-05）。
 */

const NOT_FOUND_MESSAGE = "没有这个任务或工程";

const REJECTION_CODES: Record<ActionRejection, string> = {
  task_closed: queueErrorCodes.taskClosed,
  not_queued: queueErrorCodes.notQueued,
  not_waiting: queueErrorCodes.notWaiting,
  not_retryable: queueErrorCodes.notRetryable,
  sandbox_gone: queueErrorCodes.sandboxGone,
};

/** 六个 409 的人话（规格错误码表的「什么时候」一栏）；用例给了更具体的原因就用它。 */
const REJECTION_MESSAGES: Record<ActionRejection, string> = {
  task_closed: "任务已经收场了（完成、失败或已取消），不能再这样操作",
  not_queued: "只有排队中的任务能置顶",
  not_waiting: "只有等人的任务能继续",
  not_retryable: "只有失败或已取消的任务能重试",
  sandbox_gone: "任务的沙盒已经被废弃，继续不了：取消它，或者等它收场后重试",
};

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、派发器（测试直接调它跑一拍）。 */
export interface QueueModule {
  bindings: readonly AnyRouteBinding[];
  service: QueueService;
  dispatcher: Dispatcher;
}

/**
 * 记录怎么回给调用方（设计 05「契约」）：Task 恰好十七个键，时间转成带时区的 ISO 8601，没有的时间是 null；
 * 字符串没有是空串。里面没有服务器上的路径，也没有派发器的账（规格 Q-06）。
 * 2026-11-30（T-0043，审查 D-03）加 waitingReceiptSeq：触发等人的那份回执的序号，没有是 null——
 * 页面照它取那一份回执，不再从整个工程的回执里猜。
 */
export function toTask(row: TaskRow) {
  return {
    id: row.id,
    projectId: row.projectId,
    text: row.text,
    priority: priorityOf(row.priority),
    pinnedAt: isoOrNull(row.pinnedAt),
    status: statusOf(row.status),
    reason: row.reason,
    createdById: row.createdById,
    source: row.source,
    dedupeKey: row.dedupeKey ?? "",
    attempt: row.attempt,
    sandboxId: row.sandboxId ?? "",
    mergeCommit: row.mergeCommit ?? "",
    createdAt: row.createdAt.toISOString(),
    dispatchedAt: isoOrNull(row.dispatchedAt),
    finishedAt: isoOrNull(row.finishedAt),
    waitingReceiptSeq: row.waitingReceiptSeq,
    sourceSessionId: row.sourceSessionId ?? null,
  };
}

/** 本模块唯一出口。依赖全部由创建函数传进来，模块不自己去拿。 */
export function createQueueModule(deps: QueueDeps): QueueModule {
  const resolved = resolveQueueDeps(deps);
  const ctx = createQueueContext(resolved);
  const throttle = createLogThrottle();
  // 派发器在组合根构造模块时建，createQueueModule 把它交出来（设计 05「派发器」）。
  const dispatcher = createDispatcher({
    runTick: () => runTick(ctx, throttle),
    hasOpenWork: () => resolved.repo.hasOpenWork(resolved.db),
    timers: resolved.timers,
    tickMs: resolved.tuning.tickMs,
    shutdownWaitMs: resolved.tuning.shutdownWaitMs,
    log: resolved.log,
  });
  const service = createQueueService(ctx, dispatcher);

  const caller = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
  const traceId = (c: Context<AppEnv>) => c.get("requestId");
  const taskJson = (c: Context<AppEnv>, row: TaskRow, status: 200) =>
    c.json({ task: toTask(row) }, status);
  const rejected = (c: Context<AppEnv>, result: Extract<ActionResult, { kind: "rejected" }>) =>
    fail(c, 409, REJECTION_CODES[result.code], result.detail ?? REJECTION_MESSAGES[result.code]);
  const action = (c: Context<AppEnv>, result: ActionResult) => {
    if (result.kind === "ok") return taskJson(c, result.task, 200);
    if (result.kind === "not_found") return notFound(c);
    if (result.kind === "rejected") return rejected(c, result);
    return fail(c, 422, queueErrorCodes.textBlocked, "安检拦下了这段任务说明：疑似向外传凭据", {
      hits: result.hits,
    });
  };

  return {
    service,
    dispatcher,
    bindings: [
      bind(listQueueTasksRoute, async (c) => {
        const tasks = await service.list(caller(c), c.req.valid("param").projectId);
        if (tasks === undefined) return notFound(c);
        return c.json({ tasks: tasks.map(toTask) }, 200);
      }),
      bind(enqueueTaskRoute, async (c) => {
        const result = await service.enqueue(
          caller(c),
          c.req.valid("param").projectId,
          c.req.valid("json"),
          traceId(c),
        );
        if (result.kind === "not_found") return notFound(c);
        if (result.kind === "source_session_invalid") {
          return fail(c, 400, "invalid_request", "关联的讨论会话不存在或不属于该工程");
        }
        if (result.kind === "blocked") {
          return fail(
            c,
            422,
            queueErrorCodes.textBlocked,
            "安检拦下了这段任务说明：疑似向外传凭据",
            {
              hits: result.hits,
            },
          );
        }
        // 脱敏的命中进成功体，只在脱敏时带（编排者 2026-11-29 改判）。
        const body = {
          task: toTask(result.task),
          ...(result.kind === "created" && result.hits.length > 0
            ? { inspection: { hits: result.hits } }
            : {}),
        };
        return c.json(body, result.kind === "created" ? 201 : 200);
      }),
      bind(getTaskRoute, async (c) => {
        const task = await service.get(
          caller(c),
          c.req.valid("param").projectId,
          c.req.valid("param").taskId,
        );
        return task === undefined ? notFound(c) : taskJson(c, task, 200);
      }),
      bind(cancelTaskRoute, async (c) => {
        const { projectId, taskId } = c.req.valid("param");
        return action(c, await service.cancel(caller(c), projectId, taskId, traceId(c)));
      }),
      bind(pinTaskRoute, async (c) => {
        const { projectId, taskId } = c.req.valid("param");
        return action(c, await service.pin(caller(c), projectId, taskId, traceId(c)));
      }),
      bind(resumeTaskRoute, async (c) => {
        const { projectId, taskId } = c.req.valid("param");
        return action(c, await service.resume(caller(c), projectId, taskId, traceId(c)));
      }),
      bind(retryTaskRoute, async (c) => {
        const { projectId, taskId } = c.req.valid("param");
        return action(c, await service.retry(caller(c), projectId, taskId, traceId(c)));
      }),
    ],
  };
}

export { queueContract } from "./routes.ts";
export { queueErrorCodes } from "./codes.ts";
export { createQueueRepo } from "./repo.ts";
export { createQueueService } from "./service.ts";
export type { QueueService, EnqueueInput, EnqueueInternalInput } from "./service.ts";
export { runTick } from "./dispatcher.ts";
// 派发器的定时器骨架 2026-12-03 搬进了基础包（设计 09 裁决 2）；这里转出口，老用法不改。
export { createDispatcher, type Dispatcher } from "@nexus/timers";
export {
  DEFAULT_TUNING,
  taskName,
  toTaskFacts,
  type QueueTuning,
  type QueueSessions,
  type QueueLog,
} from "./shared.ts";
export type { Caller, QueueDeps, QueueTaskFacts, QueueSettledFacts } from "./shared.ts";
export type { TaskRow, TaskPatch, QueueRepo } from "./repo.ts";
export type { EnqueueOutcome, EnqueueResult } from "./enqueue.ts";
export type { ActionResult, ActionRejection } from "./actions.ts";
export {
  TASK_ENQUEUED,
  TASK_DISPATCHED,
  TASK_PINNED,
  TASK_WAITING,
  TASK_RESUMED,
  TASK_DONE,
  TASK_FAILED,
  TASK_CANCELED,
  payloadSchemas,
} from "./events.ts";
export {
  taskSchema,
  enqueueInspectionSchema,
  enqueueTaskRequest,
  enqueueTaskResponse,
  taskStatusSchema,
  prioritySchema,
  TASK_TEXT_MAX_CODEPOINTS,
  DEDUPE_MAX_CODEPOINTS,
} from "./schemas.ts";
export type { TaskStatus, Priority } from "./schemas.ts";
export { compareForDispatch, orderForList, pickNext } from "./order.ts";
export { canTransition, TRANSITIONS } from "./transitions.ts";
export { PLATFORM_PROMPT, RESUME_PROMPT, dispatchText, resumeText } from "./prompts.ts";
