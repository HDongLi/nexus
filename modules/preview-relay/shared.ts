import type { Db, Tx } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { DEFAULT_BRANCH, type Caller, type GitRunner } from "@nexus/projects";
import type { SandboxSnapshot, WorkspaceExtractor } from "@nexus/sessions";
import type { Timers } from "@nexus/timers";
import {
  PREVIEW_RELAY_SOURCE,
  parseEventPayload,
  type PreviewRelayEventType,
  type PreviewRelayPayloadMap,
} from "./events.ts";
import type { PortPool } from "./ports.ts";
import type { PreviewInstanceRecord, PreviewRelayRepo } from "./repo.ts";
import type {
  PreviewInstanceView,
  PreviewPhase,
  PreviewStatus,
  PreviewStopReason,
  PreviewTargetKind,
} from "./schemas.ts";

/**
 * 服务端预览中继模块的共享类型、调参默认值、视图投影与事件发出上下文（设计 D2，2026-12-07）。
 * 显式通过 PreviewRelayDeps 注入 sessionCookieName、originAllowed、publicOrigin 与认证回调，
 * 与 modules/identity 及 apps/api/src/http/origin-guard.ts 保持彻底解耦（#108 审查交接备忘）。
 */

export interface PreviewRelayLog {
  info?(info: Record<string, unknown>, message: string): void;
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface PreviewAuthUser {
  id: string;
  username: string;
  isAdmin: boolean;
}

export interface PreviewAuthSession {
  user: PreviewAuthUser;
  groupIds: readonly string[];
}

export interface PreviewOriginCheck {
  method: string;
  origin: string | undefined;
  publicOrigin: string | undefined;
  protocol: string;
  host: string | undefined;
}

export type PreviewOriginAllowed = (check: PreviewOriginCheck) => boolean;

export interface PreviewProjectItem {
  id: string;
  slug: string;
}

export interface PreviewProjectsPort {
  list(caller: Caller): Promise<readonly PreviewProjectItem[]>;
  canSee(caller: Caller, projectId: string): Promise<boolean>;
  slugOf(projectId: string): Promise<string | undefined>;
  bySlug(slug: string): Promise<{ id: string } | undefined>;
}

export interface PreviewLaunchSpec {
  projectId: string;
  slug: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
}

export interface PreviewLaunchedProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<{ code: number | null; signal: string | null; error?: Error }>;
  stop(graceMs?: number, forceKillWaitMs?: number): Promise<void>;
  flushLog(): Promise<void>;
}

export type PreviewLauncher = (spec: PreviewLaunchSpec) => Promise<PreviewLaunchedProcess>;

export type HealthProbe = (input: {
  port: number;
  healthPath: string;
  signal: AbortSignal;
}) => Promise<boolean>;

export interface PreviewRelayTuning {
  portMin: number;
  portMax: number;
  maxInstances: number;
  idleTimeoutMs: number;
  buildTimeoutMs: number;
  readyTimeoutMs: number;
  healthPollIntervalMs: number;
  reapIntervalMs: number;
  activityPersistIntervalMs: number;
  maxBodyBytes: number;
  upstreamHeaderTimeoutMs: number;
  wsConnectTimeoutMs: number;
  stopGraceMs: number;
}

export const DEFAULT_TUNING: PreviewRelayTuning = {
  portMin: 19100,
  portMax: 19299,
  maxInstances: 8,
  idleTimeoutMs: 30 * 60_000,
  buildTimeoutMs: 300_000,
  readyTimeoutMs: 90_000,
  healthPollIntervalMs: 500,
  reapIntervalMs: 60_000,
  activityPersistIntervalMs: 60_000,
  maxBodyBytes: 20 * 1024 * 1024,
  upstreamHeaderTimeoutMs: 30_000,
  wsConnectTimeoutMs: 5_000,
  stopGraceMs: 5_000,
};

export interface PreviewRelayDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  previewRoot: string;
  projectsRoot: string;
  dataDir: string;
  git: GitRunner;
  repoPathOf(projectId: string): string;
  projects: PreviewProjectsPort;
  sandboxSnapshot(sandboxId: string): Promise<SandboxSnapshot | undefined>;
  authenticateSession(token: string): Promise<PreviewAuthSession | undefined>;
  /** 显式注入会话 Cookie 名称（组合根传入 SESSION_COOKIE，解耦 identity）。 */
  sessionCookieName: string;
  /** 显式注入同源校验函数（组合根传入 apps/api/src/http/origin-guard.ts 的 originAllowed）。 */
  originAllowed: PreviewOriginAllowed;
  publicOrigin?: string | undefined;
  timers?: Timers | undefined;
  repo?: PreviewRelayRepo | undefined;
  portPool?: PortPool | undefined;
  launcher?: PreviewLauncher | undefined;
  healthProbe?: HealthProbe | undefined;
  extractWorkspace?: WorkspaceExtractor | undefined;
  tuning?: Partial<PreviewRelayTuning> | undefined;
  log?: PreviewRelayLog | undefined;
  now?: (() => Date) | undefined;
}

export interface ResolvedPreviewRelayDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  previewRoot: string;
  projectsRoot: string;
  dataDir: string;
  git: GitRunner;
  repoPathOf(projectId: string): string;
  projects: PreviewProjectsPort;
  sandboxSnapshot(sandboxId: string): Promise<SandboxSnapshot | undefined>;
  authenticateSession(token: string): Promise<PreviewAuthSession | undefined>;
  sessionCookieName: string;
  originAllowed: PreviewOriginAllowed;
  publicOrigin: string | undefined;
  timers: Timers;
  repo: PreviewRelayRepo;
  portPool: PortPool;
  launcher: PreviewLauncher;
  healthProbe: HealthProbe;
  extractWorkspace: WorkspaceExtractor;
  tuning: PreviewRelayTuning;
  log: PreviewRelayLog;
  now: () => Date;
}

export interface PreviewRelayContext {
  deps: ResolvedPreviewRelayDeps;
  now(): Date;
  emit<T extends PreviewRelayEventType>(
    tx: Tx | undefined,
    type: T,
    projectId: string,
    payload: PreviewRelayPayloadMap[T],
    traceId?: string | undefined,
  ): Promise<void>;
}

export function createPreviewRelayContext(deps: ResolvedPreviewRelayDeps): PreviewRelayContext {
  return {
    deps,
    now: () => deps.now(),
    async emit(tx, type, projectId, payload, traceId) {
      const checked = parseEventPayload(type, payload);
      await deps.eventLog.emit(
        {
          type,
          source: PREVIEW_RELAY_SOURCE,
          subject: projectId,
          payload: checked,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
  };
}

/** 尚未建过预览行的工程默认视图：19 键严格形状，updatedAt 为 null。 */
export function defaultStoppedInstance(projectId: string, slug: string): PreviewInstanceView {
  return {
    projectId,
    slug,
    status: "stopped",
    phase: "idle",
    targetKind: "branch",
    sandboxId: null,
    targetRef: DEFAULT_BRANCH,
    runningCommit: "",
    latestCommit: "",
    stale: false,
    entryPath: "",
    startedById: null,
    startedAt: null,
    stoppedAt: null,
    lastActiveAt: null,
    idleExpiresAt: null,
    failureReason: "",
    stopReason: "",
    updatedAt: null,
  };
}

/** 数据库行转对外 19 键视图（绝不暴露 port、pid 或路径，PR-04）。 */
export function toPreviewInstance(
  row: PreviewInstanceRecord,
  slug: string,
  idleTimeoutMs: number,
  liveLastActiveAt?: Date | undefined,
): PreviewInstanceView {
  const status = row.status as PreviewStatus;
  const phase = row.phase as PreviewPhase;
  const targetKind = row.targetKind as PreviewTargetKind;
  const stopReason = row.stopReason as PreviewStopReason;
  const effectiveLastActive =
    liveLastActiveAt !== undefined &&
    (row.lastActiveAt === null || liveLastActiveAt.getTime() > row.lastActiveAt.getTime())
      ? liveLastActiveAt
      : row.lastActiveAt;
  const idleExpiresAt =
    status === "running" && effectiveLastActive !== null
      ? new Date(effectiveLastActive.getTime() + idleTimeoutMs).toISOString()
      : null;
  return {
    projectId: row.projectId,
    slug,
    status,
    phase,
    targetKind,
    sandboxId: row.sandboxId,
    targetRef: row.targetRef,
    runningCommit: row.runningCommit,
    latestCommit: row.latestCommit,
    stale:
      row.runningCommit !== "" && row.latestCommit !== "" && row.runningCommit !== row.latestCommit,
    entryPath: status === "running" ? `/preview/${slug}/` : "",
    startedById: row.startedById,
    startedAt: row.startedAt === null ? null : row.startedAt.toISOString(),
    stoppedAt: row.stoppedAt === null ? null : row.stoppedAt.toISOString(),
    lastActiveAt: effectiveLastActive === null ? null : effectiveLastActive.toISOString(),
    idleExpiresAt,
    failureReason: row.failureReason,
    stopReason,
    updatedAt: row.updatedAt.toISOString(),
  };
}
