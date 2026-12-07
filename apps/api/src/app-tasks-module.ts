import {
  createAppTasksModule,
  type AppTasksModule,
  type AppTasksQueuePort,
  type AppTasksRepo,
  type AppTasksTuning,
  type ProjectExists,
} from "@nexus/app-tasks";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { ProjectsModule } from "@nexus/projects";
import type { QueueModule } from "@nexus/queue";
import type { Logger } from "pino";

/**
 * 托管应用任务投递模块的组合根接线（设计 P4「组合根精确改动点」，2026-12-07）。
 * 照 feedback-module.ts 与 ai-gateway-module.ts 先例独立存放，守住 compose.ts ≤ 400 行（铁律 8）。
 */

export interface AppTasksOptions {
  /** 仓储：换成写入后抛错的桩，验管理面事务与事件一起回滚（AT-17）。 */
  repo?: AppTasksRepo;
  /** 队列入队桩：测试意外异常或特定分支时替换；不给走真实队列出口。 */
  enqueueInternal?: AppTasksQueuePort["enqueueInternal"];
  /** 工程存在性查询桩；不给走工程模块公开出口 slugOf。 */
  projectExists?: ProjectExists;
  /** 调参：如收窄 maxBodyBytes 验 413 限体（AT-11）。 */
  tuning?: Partial<AppTasksTuning>;
}

export interface AppTasksWiringInput {
  db: Db;
  log: Logger;
  now?: (() => Date) | undefined;
  appTasks?: AppTasksOptions | undefined;
}

/**
 * 生产面（NEXUS_FACE_MODE=prod）停用开发面任务队列时的占位口（PA-24、AT-15）。
 * prod 模式下 app-tasks 全部路由与守卫均不挂载，调用入队直接报错防误用。
 */
export const disabledAppTasksQueuePort: AppTasksQueuePort = {
  async enqueueInternal() {
    throw new Error("生产面未启用开发面任务队列，不支持托管应用任务投递");
  },
};

export function wireAppTasks(
  input: AppTasksWiringInput,
  parts: {
    queue: QueueModule | undefined;
    projects: ProjectsModule;
    eventLog: Pick<EventLog, "emit">;
  },
): AppTasksModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const queuePort: AppTasksQueuePort =
    parts.queue === undefined ? disabledAppTasksQueuePort : parts.queue.service;
  const options = input.appTasks;
  return createAppTasksModule({
    db: input.db,
    eventLog: parts.eventLog,
    projectExists:
      options?.projectExists ??
      ((projectId) => parts.projects.service.slugOf(projectId).then((slug) => slug !== undefined)),
    queue: {
      enqueueInternal:
        options?.enqueueInternal ?? ((enqueueInput) => queuePort.enqueueInternal(enqueueInput)),
    },
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...clock,
  });
}
