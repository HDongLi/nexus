import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { InspectionModule } from "@nexus/inspection";
import {
  createLiteratureModule,
  type LiteratureInspection,
  type LiteratureModule,
  type LiteratureRepo,
  type LiteratureTaxonomyRepo,
  type LiteratureTokensRepo,
  type LiteratureTuning,
} from "@nexus/literature";
import { createPortalRepo } from "@nexus/portal";
import type { ProjectsModule } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";

/**
 * 纯粹文献馆组合根无环接线（2026-12-10 T-0120，2026-12-11 T-0125 注入门户业务域只读读取器）：
 * 仅注入 db、eventLog、inspection.inspect（9 类凭据检查件）、工程只读可见性/短名反查闭包，
 * 以及经 @nexus/portal createPortalRepo 注入的事务外只读 resolveProjectBusinessDomain。
 */

export interface LiteratureOptions {
  repo?: LiteratureRepo | undefined;
  tokensRepo?: LiteratureTokensRepo | undefined;
  taxonomyRepo?: LiteratureTaxonomyRepo | undefined;
  inspect?: LiteratureInspection | undefined;
  resolveProjectBusinessDomain?: ((projectId: string) => Promise<string | undefined>) | undefined;
  timers?: Timers | undefined;
  tuning?: Partial<LiteratureTuning> | undefined;
}

export function wireLiterature(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    literature?: LiteratureOptions | undefined;
    fallbackInspect?: LiteratureInspection | undefined;
  },
  parts: {
    projects: ProjectsModule;
    inspection: InspectionModule;
    eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  },
): LiteratureModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.literature;
  const portalRepo = createPortalRepo();
  return createLiteratureModule({
    db: input.db,
    eventLog: parts.eventLog,
    inspect: options?.inspect ?? input.fallbackInspect ?? parts.inspection.inspect,
    canEditProject: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
    listEditableProjectIds: async (caller) => {
      const editable = await parts.projects.service.listEditable(caller);
      return editable.map((p) => p.id);
    },
    isProjectAdmin: (projectId, userId) => parts.projects.service.isProjectAdmin(projectId, userId),
    projectExists: (projectId) =>
      parts.projects.service.slugOf(projectId).then((slug) => slug !== undefined),
    resolveProjectIdBySlug: async (slug) => {
      const found = await parts.projects.service.bySlug(slug);
      return found?.id;
    },
    resolveProjectBusinessDomain:
      options?.resolveProjectBusinessDomain ??
      (async (projectId) => (await portalRepo.findByProjectId(input.db, projectId))?.category),
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.tokensRepo === undefined ? {} : { tokensRepo: options.tokensRepo }),
    ...(options?.taxonomyRepo === undefined ? {} : { taxonomyRepo: options.taxonomyRepo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...clock,
  });
}
