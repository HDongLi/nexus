import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import {
  createOntologyModule,
  type OntologyModule,
  type OntologyRepo,
  type OntologyTuning,
} from "@nexus/ontology-module";
import type { ProjectsModule } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";

/**
 * 企业纯粹客观语义本体（Is）组合根无环接线（2026-12-12 T-0137，设计 §1.2 & §2.2）：
 * 仅向 createOntologyModule 注入 db、eventLog、timers、log、now 与 projects 只读编辑可见范围闭包，
 * 零反向依赖业务模块，prod 部署面不挂载 HTTP 路由且不启动后台游标。
 */

export interface OntologyOptions {
  repo?: OntologyRepo | undefined;
  timers?: Timers | undefined;
  tuning?: Partial<OntologyTuning> | undefined;
}

export function wireOntology(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    ontology?: OntologyOptions | undefined;
  },
  parts: {
    projects: ProjectsModule;
    eventLog: Pick<EventLog, "listAfter" | "subscribe">;
  },
): OntologyModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.ontology;
  return createOntologyModule({
    db: input.db,
    eventLog: parts.eventLog,
    canEditProject: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
    listEditableProjectIds: async (caller) => {
      const editable = await parts.projects.service.listEditable(caller);
      return editable.map((p) => p.id);
    },
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...clock,
  });
}
