import {
  ZERO_PROJECT_ID,
  createAgentTopologyModule,
  type AgentTopologyInspection,
  type AgentTopologyModule,
  type AgentTopologyPortalPort,
  type AgentTopologyProjectsPort,
  type AgentTopologyQueuePort,
  type AgentTopologyRepo,
  type AgentTopologyStalkerPort,
} from "@nexus/agent-topology";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { InspectionModule } from "@nexus/inspection";
import type { PortalModule } from "@nexus/portal";
import type { ProjectsModule } from "@nexus/projects";
import type { QueueModule } from "@nexus/queue";
import type { StalkerModule } from "@nexus/stalker-module";
import type { Logger } from "pino";

/**
 * 零常驻进程声明式全系统职能 Agent 组织拓扑模块的组合根无环接线（2026-12-11 T-0129，设计 §1.5、§4.3）。
 * 独立存放守住 compose.ts <= 400 行（铁律 8）；模块零后台定时器，无需挂载 compose-boot.ts 或 shutdown.ts。
 */

export interface AgentTopologyOptions {
  repo?: AgentTopologyRepo | undefined;
  projects?: Partial<AgentTopologyProjectsPort> | undefined;
  portal?: AgentTopologyPortalPort | undefined;
  queue?: Partial<AgentTopologyQueuePort> | undefined;
  stalker?: AgentTopologyStalkerPort | undefined;
  inspect?: AgentTopologyInspection | undefined;
}

export const disabledAgentTopologyQueuePort: AgentTopologyQueuePort = {
  async countOpenTasks() {
    return 0;
  },
  async enqueueInternal() {
    throw new Error("生产面未启用开发面任务队列，不支持组织拓扑受控派单");
  },
};

export function buildAgentTopologyQueuePort(queue: QueueModule): AgentTopologyQueuePort {
  return {
    async countOpenTasks(projectId) {
      const check = await queue.service.projectDeletionCheck(projectId);
      return check.openTasks;
    },
    async enqueueInternal(req) {
      const out = await queue.service.enqueueInternal({
        projectId: req.projectId,
        text: req.text,
        priority: req.priority,
        source: req.source,
        ...(req.dedupeKey === undefined ? {} : { dedupeKey: req.dedupeKey }),
        createdById: req.createdById,
        ...(req.traceId === undefined ? {} : { traceId: req.traceId }),
      });
      if (out.kind === "created") {
        return { kind: "created", taskId: out.task.id, text: out.task.text, hits: out.hits };
      }
      if (out.kind === "existing") {
        return { kind: "existing", taskId: out.task.id, text: out.task.text };
      }
      if (out.kind === "blocked") {
        return { kind: "blocked", hits: out.hits };
      }
      return { kind: "invalid", reason: out.reason };
    },
  };
}

export function wireAgentTopology(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    agentTopology?: AgentTopologyOptions | undefined;
    fallbackInspect?: AgentTopologyInspection | undefined;
  },
  parts: {
    isProdFace: boolean;
    projects: ProjectsModule;
    portal: PortalModule;
    queue: QueueModule | undefined;
    stalker: StalkerModule | undefined;
    inspection: InspectionModule;
    eventLog: Pick<EventLog, "emit" | "notify">;
  },
): AgentTopologyModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.agentTopology;
  const systemCaller = { id: ZERO_PROJECT_ID, isAdmin: true, groupIds: [] as string[] };
  const baseQueuePort =
    parts.isProdFace || parts.queue === undefined
      ? disabledAgentTopologyQueuePort
      : buildAgentTopologyQueuePort(parts.queue);

  return createAgentTopologyModule({
    db: input.db,
    eventLog: parts.eventLog,
    projects: {
      listAllProjects:
        options?.projects?.listAllProjects ?? (() => parts.projects.service.list(systemCaller)),
      projectExists:
        options?.projects?.projectExists ??
        ((projectId) =>
          parts.projects.service.slugOf(projectId).then((slug) => slug !== undefined)),
      isProjectAdmin:
        options?.projects?.isProjectAdmin ??
        ((projectId, userId) => parts.projects.service.isProjectAdmin(projectId, userId)),
      canEditProject:
        options?.projects?.canEditProject ??
        ((caller, projectId) => parts.projects.service.canEdit(caller, projectId)),
    },
    portal: options?.portal ?? {
      async listProjectCategories() {
        const res = await parts.portal.service.listAdminApps(systemCaller);
        if (res.kind !== "ok") return new Map();
        return new Map(res.apps.map((app) => [app.projectId, app.entry.category]));
      },
    },
    queue: {
      countOpenTasks: options?.queue?.countOpenTasks ?? baseQueuePort.countOpenTasks,
      enqueueInternal: options?.queue?.enqueueInternal ?? baseQueuePort.enqueueInternal,
    },
    stalker: options?.stalker ?? {
      async listActiveItems() {
        if (parts.isProdFace || parts.stalker === undefined) return [];
        const out = await parts.stalker.service.listItems(systemCaller, {
          activeOnly: true,
          limit: 100,
        });
        return out.items;
      },
    },
    inspect: options?.inspect ?? input.fallbackInspect ?? parts.inspection.inspect,
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    log: input.log,
    ...clock,
  });
}
