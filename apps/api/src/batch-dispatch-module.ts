import {
  createBatchDispatchModule,
  type BatchDispatchModule,
  type BatchDispatchQueuePort,
  type BatchDispatchTuning,
  type CanSeeProject,
} from "@nexus/batch-dispatch";
import type { EventLog } from "@nexus/event-log";
import type { ProjectsModule } from "@nexus/projects";
import type { QueueModule } from "@nexus/queue";
import type { Logger } from "pino";

/**
 * 多工程批量派单模块的组合根接线（设计 D3，2026-12-07）。
 * 参照 app-tasks-module.ts 独立存放，守住 compose.ts ≤ 400 行（铁律 8）。
 */

export interface BatchDispatchOptions {
  /** 队列入队桩：测试单工程异常隔离或差异化安检时替换；不给走真实队列出口。 */
  enqueueInternal?: BatchDispatchQueuePort["enqueueInternal"];
  /** 工程可见性桩；不给走工程模块公开出口 canSee。 */
  canSeeProject?: CanSeeProject;
  /** 调参：如收窄 maxProjects 在集成测试中低成本验收超限 400（BD-02）。 */
  tuning?: Partial<BatchDispatchTuning>;
}

export interface BatchDispatchWiringInput {
  log: Logger;
  now?: (() => Date) | undefined;
  batchDispatch?: BatchDispatchOptions | undefined;
}

/**
 * 生产面（NEXUS_FACE_MODE=prod）停用开发面任务队列时的占位口（PA-24、BD-11）。
 * prod 模式下 batch-dispatch 路由不挂载，调用入队直接报错防误用。
 */
export const disabledBatchDispatchQueuePort: BatchDispatchQueuePort = {
  async enqueueInternal() {
    throw new Error("生产面未启用开发面任务队列，不支持多工程批量派单");
  },
};

export function wireBatchDispatch(
  input: BatchDispatchWiringInput,
  parts: {
    queue: QueueModule | undefined;
    projects: ProjectsModule;
    eventLog: Pick<EventLog, "emit">;
  },
): BatchDispatchModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const queuePort: BatchDispatchQueuePort =
    parts.queue === undefined ? disabledBatchDispatchQueuePort : parts.queue.service;
  const options = input.batchDispatch;
  return createBatchDispatchModule({
    eventLog: parts.eventLog,
    canSeeProject:
      options?.canSeeProject ??
      ((caller, projectId) => parts.projects.service.canEdit(caller, projectId)),
    queue: {
      enqueueInternal:
        options?.enqueueInternal ?? ((enqueueInput) => queuePort.enqueueInternal(enqueueInput)),
    },
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...clock,
  });
}
