import { isSafeFileName, type BackupArtifactShape } from "@nexus/backup";
import type { Db, Tx } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import { ExecutorError, type Connection, type Executor, type ServerFacts } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { DR_EXTENSION_EVENT_SOURCE, parseEventPayload, type DrEventType } from "./events.ts";
import { ObjectStoreError, type ObjectStoreAdapter } from "./object-store.ts";
import {
  createDrExtensionRepo,
  type DrExtensionRepo,
  type DrItemRow,
  type DrRunRow,
} from "./repo.ts";
import type {
  DrItemShape,
  DrItemStatus,
  DrItemTargetKind,
  DrRunShape,
  DrRunStatus,
} from "./schemas.ts";
import type { UptimeMonitorAdapter } from "./uptime-monitor.ts";

/**
 * 异地容灾定制扩展共享依赖、缺省调参、纯判定函数、脱敏人话表与 DTO 投影
 * （规格 DR-04、DR-05、DR-13；设计 P6 §1.4）。
 */

export interface DrTuning {
  keepCopies: number;
  staleThresholdHours: number;
  downloadTimeoutMs: number;
  progressThrottleMs: number;
  shutdownWaitMs: number;
  uptimeCacheTtlMs: number;
  uptimeStaleTtlMs: number;
  uptimeRefreshCooldownMs: number;
}

export const DEFAULT_DR_TUNING: Readonly<DrTuning> = {
  keepCopies: 7,
  staleThresholdHours: 168,
  downloadTimeoutMs: 10 * 60_000,
  progressThrottleMs: 1_000,
  shutdownWaitMs: 2_000,
  uptimeCacheTtlMs: 30_000,
  uptimeStaleTtlMs: 300_000,
  uptimeRefreshCooldownMs: 3_000,
};

export interface DrLog {
  info?(info: Record<string, unknown>, message: string): void;
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface DrExtensionDeps {
  db: Db;
  repo?: DrExtensionRepo | undefined;
  eventLog: EventLog;
  listLatestRetainedArtifacts(): Promise<BackupArtifactShape[]>;
  projectExists?(projectId: string): Promise<boolean>;
  servers: {
    connectionOf(serverId: string): Promise<Connection | undefined>;
    factsOf(serverId: string): Promise<ServerFacts | undefined>;
  };
  executor: Executor;
  objectStore?: ObjectStoreAdapter | undefined;
  uptimeMonitor?: UptimeMonitorAdapter | undefined;
  stagingRoot?: string | undefined;
  timers?: Timers | undefined;
  log?: DrLog | undefined;
  now?: (() => Date) | undefined;
  tuning?: Partial<DrTuning> | undefined;
}

export interface ResolvedDrExtensionDeps extends DrExtensionDeps {
  repo: DrExtensionRepo;
  timers: Timers;
  log: DrLog;
  now: () => Date;
  tuning: DrTuning;
}

export interface DrExtensionContext {
  deps: ResolvedDrExtensionDeps;
  now(): Date;
  emit(
    tx: Tx,
    type: DrEventType,
    subject: string,
    payload: Record<string, unknown>,
    occurredAt: Date,
    traceId?: string | undefined,
  ): Promise<void>;
}

export interface EligibleDrArtifact {
  id: string;
  bindingId: string;
  projectId: string;
  serverId: string;
  targetKind: DrItemTargetKind;
  declaredPath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export function resolveDrExtensionDeps(deps: DrExtensionDeps): ResolvedDrExtensionDeps {
  return {
    ...deps,
    repo: deps.repo ?? createDrExtensionRepo(),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_DR_TUNING, ...deps.tuning },
  };
}

export function createDrExtensionContext(deps: ResolvedDrExtensionDeps): DrExtensionContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, subject, payload, occurredAt, traceId) {
      const checked = parseEventPayload(type, payload);
      await deps.eventLog.emit(
        {
          type,
          source: DR_EXTENSION_EVENT_SOURCE,
          subject,
          payload: checked,
          occurredAt: occurredAt.toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
  };
}

/**
 * 双层防线之一：严格过滤出允许推云的工程保留备份产物（规格 DR-05）。
 * 任何 targetKind === "registry"、缺少关联外键、非 retained 或文件名不安全的条目一律拒绝并记告警。
 */
export function filterEligibleArtifacts(
  artifacts: readonly BackupArtifactShape[],
  options?: { projectId?: string | undefined; log?: DrLog | undefined },
): EligibleDrArtifact[] {
  const result: EligibleDrArtifact[] = [];
  for (const item of artifacts) {
    if (
      item.targetKind === "registry" ||
      item.bindingId === null ||
      item.projectId === null ||
      item.serverId === null
    ) {
      options?.log?.warn(
        { artifactId: item.id, targetKind: item.targetKind },
        "安全拦截：异地容灾拒绝平台本机快照或缺少绑定关系的产物",
      );
      continue;
    }
    if (item.targetKind !== "db" && item.targetKind !== "file" && item.targetKind !== "dir") {
      options?.log?.warn(
        { artifactId: item.id, targetKind: item.targetKind },
        "安全拦截：异地容灾忽略未知类型备份产物",
      );
      continue;
    }
    if (item.status !== "retained") continue;
    if (!isSafeFileName(item.fileName)) {
      options?.log?.warn({ artifactId: item.id }, "安全拦截：异地容灾忽略文件名不安全的备份产物");
      continue;
    }
    if (options?.projectId !== undefined && item.projectId !== options.projectId) continue;
    result.push({
      id: item.id,
      bindingId: item.bindingId,
      projectId: item.projectId,
      serverId: item.serverId,
      targetKind: item.targetKind,
      declaredPath: item.declaredPath,
      fileName: item.fileName,
      sizeBytes: item.sizeBytes,
      sha256: item.sha256,
      createdAt: item.createdAt,
    });
  }
  return result.sort(
    (a, b) =>
      a.projectId.localeCompare(b.projectId) ||
      a.bindingId.localeCompare(b.bindingId) ||
      a.declaredPath.localeCompare(b.declaredPath) ||
      a.id.localeCompare(b.id),
  );
}

/** 运行终态归类（规格 DR-13）。 */
export function classifyDrRunStatus(
  succeededCount: number,
  failedCount: number,
  skippedCount: number,
): "succeeded" | "partial" | "failed" {
  if (failedCount === 0) return "succeeded";
  return succeededCount + skippedCount > 0 ? "partial" : "failed";
}

/** 新鲜度判定：从未成功或超过阈值小时数即判陈旧（规格 DR-13）。 */
export function isDrStale(
  lastSucceededAt: string,
  now: Date,
  staleThresholdHours: number,
): boolean {
  if (lastSucceededAt === "") return true;
  const ms = Date.parse(lastSucceededAt);
  if (!Number.isFinite(ms)) return true;
  return now.getTime() - ms > staleThresholdHours * 3_600_000;
}

export function formatDrRunSummary(
  succeededCount: number,
  failedCount: number,
  skippedCount: number,
): string {
  return `成功 ${String(succeededCount)} 项，跳过 ${String(skippedCount)} 项，失败 ${String(failedCount)} 项`;
}

export const drSentences = {
  alreadyRunning: "已有一次异地容灾推送正在进行，请等待当前运行完成",
  noArtifacts: "当前没有可推送的工程保留备份产物",
  projectNotFound: "没有这个工程",
  runNotFound: "没有这次异地容灾运行记录",
  interruptedAtBoot: "平台重启时推云中断",
  runCrashed: "异地容灾推送过程中发生未预期异常",
  remoteAlreadyUpToDate: "远端对象已存在且校验和一致，已跳过",
  deployKeyMissing: "平台未配置部署钥匙，无法从目标服务器拉取备份",
  serverUnconfigured: "服务器未配置连接档案或应用根目录",
  checksumMismatch: "拉取后的校验和与备份账本不一致，已中止上传",
} as const;

export function reasonForDownloadError(err: unknown): string {
  if (err instanceof ExecutorError) {
    switch (err.kind) {
      case "timed_out":
        return "从目标服务器拉取备份超时";
      case "unreachable":
        return "无法连接到目标服务器";
      case "auth_rejected":
        return "目标服务器连接鉴权失败";
      case "host_unknown":
        return "目标服务器主机指纹未登记";
      case "host_key_mismatch":
        return "目标服务器主机指纹不匹配";
      case "aborted":
        return "拉取备份已中止";
      case "unavailable":
        return "平台拉取工具或暂存目录不可用";
      case "remote_failed":
        return "目标服务器上无法读取该备份产物";
    }
  }
  return "从目标服务器拉取备份失败";
}

export function reasonForObjectStoreError(err: unknown): string {
  if (err instanceof ObjectStoreError) {
    switch (err.kind) {
      case "auth_failed":
        return "对象存储凭据校验失败";
      case "bucket_not_found":
        return "目标对象存储桶不存在";
      case "timed_out":
        return "对象存储请求超时";
      case "network_error":
        return "无法连接到对象存储服务";
      case "aborted":
        return "对象存储上传已中止";
      case "remote_error":
        return "对象存储服务返回异常响应";
    }
  }
  return "上传至对象存储失败";
}

export function toDrRun(row: DrRunRow): DrRunShape {
  return {
    id: row.id,
    trigger: "manual",
    provider: row.provider,
    status: row.status as DrRunStatus,
    force: row.force,
    projectId: row.projectId,
    createdById: row.createdById,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt === null ? "" : row.finishedAt.toISOString(),
    totalItems: row.totalItems,
    completedItems: row.completedItems,
    succeededCount: row.succeededCount,
    failedCount: row.failedCount,
    skippedCount: row.skippedCount,
    totalBytes: Number(row.totalBytes),
    uploadedBytes: Number(row.uploadedBytes),
    currentLabel: row.currentLabel,
    summary: row.summary,
  };
}

export function toDrItem(row: DrItemRow): DrItemShape {
  return {
    id: row.id,
    artifactId: row.artifactId,
    bindingId: row.bindingId,
    projectId: row.projectId,
    serverId: row.serverId,
    targetKind: row.targetKind as DrItemTargetKind,
    declaredPath: row.declaredPath,
    fileName: row.fileName,
    sizeBytes: Number(row.sizeBytes),
    sha256: row.sha256,
    status: row.status as DrItemStatus,
    reason: row.reason,
    finishedAt: row.finishedAt.toISOString(),
  };
}
