import type { Db } from "@nexus/db";
import type { DeployModule } from "@nexus/deploy";
import type { EventLog } from "@nexus/event-log";
import { createPortalModule, type PortalModule, type PortalRepo } from "@nexus/portal";
import type { ProjectsModule } from "@nexus/projects";
import type { ServersModule } from "@nexus/servers";

/**
 * 门户模块的组合根接线（设计 P2「模块边界」，2026-12-06 W2-P2-BE）。
 * 这里只有装配，没有业务（主张 P4）：把工程、发布、服务器的只读出口与事件日志接给门户模块，
 * 三个上游模块对门户零 import，读接口不接执行器也不接 git（AP-04）。
 */

export interface PortalOptions {
  /** 仓储替换缝：集成测试可换成写入后抛错的桩验证事务回滚。 */
  repo?: PortalRepo;
}

export interface PortalWiringInput {
  db: Db;
  now?: (() => Date) | undefined;
  portal?: PortalOptions | undefined;
}

export function wirePortal(
  input: PortalWiringInput,
  parts: {
    projects: ProjectsModule;
    deploy: DeployModule;
    servers: ServersModule;
    eventLog: EventLog;
  },
): PortalModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  return createPortalModule({
    db: input.db,
    eventLog: parts.eventLog,
    projects: {
      list: (caller) => parts.projects.service.list(caller),
      slugOf: (projectId) => parts.projects.service.slugOf(projectId),
      groupCoverageByProject: () => parts.projects.service.groupCoverageByProject(),
      isProjectAdmin: (projectId, userId) =>
        parts.projects.service.isProjectAdmin(projectId, userId),
      listAdministeredProjectIds: (userId) =>
        parts.projects.service.listAdministeredProjectIds(userId),
      viewerCoverageByProject: () => parts.projects.service.viewerCoverageByProject(),
    },
    deploy: {
      listAllBindings: () => parts.deploy.service.listAllBindings(),
      deployedTargetOf: (projectId) => parts.deploy.service.deployedTargetOf(projectId),
    },
    servers: {
      factsOf: (serverId) => parts.servers.service.factsOf(serverId),
    },
    ...(input.portal?.repo === undefined ? {} : { repo: input.portal.repo }),
    ...clock,
  });
}
