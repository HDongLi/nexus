import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { SESSION_COOKIE } from "@nexus/http-kit";
import type { IdentityModule } from "@nexus/identity";
import {
  createPreviewRelayModule,
  type HealthProbe,
  type PortPool,
  type PreviewLauncher,
  type PreviewRelayModule,
  type PreviewRelayRepo,
  type PreviewRelayTuning,
} from "@nexus/preview-relay";
import { projectRepoPath, type GitRunner, type ProjectsModule } from "@nexus/projects";
import type { SessionsModule, WorkspaceExtractor } from "@nexus/sessions";
import { createRealTimers, type Timers } from "@nexus/timers";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Logger } from "pino";
import { originAllowed } from "./http/origin-guard.ts";

/**
 * 服务端预览中继模块的组合根接线（设计 D2，#108 审查备忘落实，2026-12-07）。
 * 显式经 PreviewRelayDeps 注入 sessionCookieName: SESSION_COOKIE、originAllowed 与 publicOrigin，
 * 使 modules/preview-relay 与 modules/identity 及 apps/api/src/http/origin-guard.ts 保持彻底解耦。
 */

export interface PreviewRelayOptions {
  previewRoot?: string;
  repo?: PreviewRelayRepo;
  timers?: Timers;
  portPool?: PortPool;
  launcher?: PreviewLauncher;
  healthProbe?: HealthProbe;
  extractWorkspace?: WorkspaceExtractor;
  tuning?: Partial<PreviewRelayTuning>;
}

export interface PreviewRelayWiringInput {
  db: Db;
  log: Logger;
  projectsRoot: string;
  dataDir: string;
  previewRoot?: string | undefined;
  publicOrigin?: string | undefined;
  git: GitRunner;
  now?: (() => Date) | undefined;
  previewRelay?: PreviewRelayOptions | undefined;
}

export function wirePreviewRelay(
  input: PreviewRelayWiringInput,
  parts: {
    projects: ProjectsModule;
    sessions: SessionsModule;
    identity: IdentityModule;
    eventLog: Pick<EventLog, "emit">;
  },
): PreviewRelayModule {
  const options = input.previewRelay;
  const previewRoot = options?.previewRoot ?? input.previewRoot ?? join(input.dataDir, "previews");

  return createPreviewRelayModule({
    db: input.db,
    eventLog: parts.eventLog,
    previewRoot,
    projectsRoot: input.projectsRoot,
    dataDir: input.dataDir,
    git: input.git,
    repoPathOf: (projectId) => projectRepoPath(input.projectsRoot, projectId),
    projects: {
      list: async (caller) => {
        const rows = await parts.projects.service.listEditable(caller);
        return rows.map((row) => ({ id: row.id, slug: row.slug }));
      },
      canSee: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
      slugOf: (projectId) => parts.projects.service.slugOf(projectId),
      bySlug: (slug) => parts.projects.service.bySlug(slug),
    },
    sandboxSnapshot: (sandboxId) => parts.sessions.service.sandboxSnapshot(sandboxId),
    authenticateSession: async (token) => {
      const authenticated = await parts.identity.service.authenticate(token);
      if (authenticated === undefined) return undefined;
      return { user: authenticated.user, groupIds: authenticated.groupIds };
    },
    sessionCookieName: SESSION_COOKIE,
    originAllowed,
    publicOrigin: input.publicOrigin,
    timers: options?.timers ?? createRealTimers(),
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.portPool === undefined ? {} : { portPool: options.portPool }),
    ...(options?.launcher === undefined ? {} : { launcher: options.launcher }),
    ...(options?.healthProbe === undefined ? {} : { healthProbe: options.healthProbe }),
    ...(options?.extractWorkspace === undefined
      ? {}
      : { extractWorkspace: options.extractWorkspace }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/** 启动前确保预览根目录可建并返回解析后的绝对路径（同 ensureProjectDocsRoot / ensureDataJobsRoot）。 */
export async function ensurePreviewRoot(root: string): Promise<string> {
  const resolved = resolve(root);
  try {
    await mkdir(resolved, { recursive: true });
    return resolved;
  } catch (err) {
    throw new Error(`预览根目录建不出来（PREVIEW_ROOT=${root}）`, { cause: err });
  }
}
