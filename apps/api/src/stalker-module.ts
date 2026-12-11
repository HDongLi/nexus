import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { ProjectsModule } from "@nexus/projects";
import {
  createStalkerModule,
  type StalkerModule,
  type StalkerRepo,
  type StalkerTuning,
} from "@nexus/stalker-module";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";

/**
 * 在途任务球权计分牌组合根无环接线（2026-12-10 T-0120，设计 3A §3.1）：
 * 严守「绝不当派单邮差」红线：仅向 createStalkerModule 注入 db、eventLog、timers、log、now
 * 与 projects 模块纯只读可见性闭包，零接触 sessions、queue、deploy、face-bridge、feedback、cybernetics。
 */

export interface StalkerOptions {
  repo?: StalkerRepo | undefined;
  timers?: Timers | undefined;
  tuning?: Partial<StalkerTuning> | undefined;
}

export function wireStalker(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    stalker?: StalkerOptions | undefined;
  },
  parts: {
    projects: ProjectsModule;
    eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  },
): StalkerModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.stalker;
  return createStalkerModule({
    db: input.db,
    eventLog: parts.eventLog,
    canEditProject: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
    listEditableProjectIds: async (caller) => {
      const editable = await parts.projects.service.listEditable(caller);
      return editable.map((p) => p.id);
    },
    isProjectAdmin: (projectId, userId) => parts.projects.service.isProjectAdmin(projectId, userId),
    listAdministeredProjectIds: (userId) =>
      parts.projects.service.listAdministeredProjectIds(userId),
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...clock,
  });
}
