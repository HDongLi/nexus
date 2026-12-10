import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import {
  createFeedbackModule,
  type FeedbackDeps,
  type FeedbackLikesRepo,
  type FeedbackModule,
  type FeedbackRepo,
  type QueuePort,
} from "@nexus/feedback";
import type { ProjectsModule } from "@nexus/projects";
import type { QueueDeps, QueueModule } from "@nexus/queue";
import type { Logger } from "pino";

/**
 * 意见模块的组合根接线（设计 11「模块边界」末段，2026-12-03 T-0093）。先例是 deploy-module.ts：这里只有装配，没有业务（主张 P4）。
 * 意见模块在队列之后才建（它要队列的入队用例和事实查询）；队列的收场回调经闭包取稍后才装好的意见模块，
 * 接线在 compose.ts（同 deploy 给 onMerged 的接法）。
 */

/** 意见模块的可替换件（规格 FB-24、FB-25、FB-37 的验收缝）。不给就是真的；集成测试换桩。 */
export interface FeedbackOptions {
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 FB-37）、接受的两步（规格 FB-24）。 */
  repo?: FeedbackRepo;
  /** 点赞的仓储：同上（规格 FB-37 的点赞那一景不要求，留着对称）。 */
  likesRepo?: FeedbackLikesRepo;
  /** 入队用例的桩（2026-12-03 审查观察 a 的用例）：包着真的，让它返回之前另一个请求插进来。不给就是真的。 */
  enqueueInternal?: QueuePort["enqueueInternal"];
  /** 事实查询的桩：计数的（规格 FB-31）、回「已取消」的（规格 FB-25）、回 undefined 的（规格 FB-29）。 */
  taskFactsOf?: QueuePort["taskFactsOf"];
  /** 限频窗口的替换（缺省 60 秒；时限类的要求才拨）。 */
  rateWindowMs?: number;
}

export interface FeedbackWiringInput {
  db: Db;
  log: Logger;
  /** 组合根把它的 ComposeInput 整个传进来（多出来的属性不看）：所以这两项带上 undefined，和那边的可选属性对得上。 */
  now?: (() => Date) | undefined;
  feedback?: FeedbackOptions | undefined;
}

/**
 * 生产面（NEXUS_FACE_MODE=prod）停用开发面任务队列时的只读占位口（设计 P1「组合根与面模式隔离」，2026-12-06）。
 * 读查询安全返回空/未找到，接受进队列路由本身在 prod 模式下不挂载，调用入队直接报错防误用。
 */
export const disabledQueuePort: QueuePort = {
  async enqueueInternal() {
    throw new Error("生产面未启用开发面任务队列，不支持将意见接受进队列");
  },
  async taskFactsOf() {
    return undefined;
  },
  async queuedOfSource() {
    return [];
  },
  async cancelQueued() {
    return { kind: "not_found" };
  },
};

/**
 * 意见模块对工程模块只问两个只读出口（canSee、slugOf，裁决 5）；对队列模块只认出口上的四样
 * （enqueueInternal、taskFactsOf，清孤儿用的 queuedOfSource、cancelQueued——后两样 2026-12-03 随审查的观察 a、b 加），
 * 实例由这里接进去——两个模块互不 import。prod 模式下 queue 为 undefined，落到 disabledQueuePort。
 */
export function wireFeedback(
  input: FeedbackWiringInput,
  parts: {
    queue: QueueModule | undefined;
    projects: ProjectsModule;
    eventLog: EventLog;
    bridgeHooks?: {
      managedOnDev?: boolean | undefined;
      onProdFeedbackCreated?: FeedbackDeps["onProdFeedbackCreated"];
      onProdFeedbackReplied?: FeedbackDeps["onProdFeedbackReplied"];
      onDevRemoteFeedbackChanged?: FeedbackDeps["onDevRemoteFeedbackChanged"];
    };
  },
): FeedbackModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const queuePort: QueuePort = parts.queue === undefined ? disabledQueuePort : parts.queue.service;
  const options = input.feedback;
  return createFeedbackModule({
    db: input.db,
    eventLog: parts.eventLog,
    canSeeProject: (caller, projectId) => parts.projects.service.canSee(caller, projectId),
    slugOf: (projectId) => parts.projects.service.slugOf(projectId),
    queue: {
      enqueueInternal:
        options?.enqueueInternal ?? ((enqueueInput) => queuePort.enqueueInternal(enqueueInput)),
      taskFactsOf: options?.taskFactsOf ?? ((taskId) => queuePort.taskFactsOf(taskId)),
      queuedOfSource: (source) => queuePort.queuedOfSource(source),
      cancelQueued: (taskId, reason) => queuePort.cancelQueued(taskId, reason),
    },
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.likesRepo === undefined ? {} : { likesRepo: options.likesRepo }),
    ...(options?.rateWindowMs === undefined ? {} : { rateWindowMs: options.rateWindowMs }),
    ...(parts.bridgeHooks === undefined ? {} : parts.bridgeHooks),
    log: input.log,
    ...clock,
  });
}

/**
 * 队列的收场回调的缺省接法：经闭包取稍后才装好的意见模块（设计 11「组合根怎么接」）。
 * 取不到就是接线错了——抛出去、被队列记进日志，那条意见留给意见模块的启动对账兜底。
 */
export function onTaskSettledFor(
  get: () => FeedbackModule | undefined,
): NonNullable<QueueDeps["onSettled"]> {
  return (facts) => {
    const feedback = get();
    if (feedback === undefined) throw new Error("意见模块还没装好");
    return feedback.service.onTaskSettled(facts);
  };
}
