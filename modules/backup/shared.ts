import { DEFAULT_PATHS_MAX, type BackupSummary } from "@nexus/data-map";
import type { Db, Tx } from "@nexus/db";
import type { BindingShape } from "@nexus/deploy";
import type { EventLog } from "@nexus/event-log";
import type { GitRunner } from "@nexus/projects";
import { ExecutorError, type Connection, type Executor, type ServerFacts } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { payloadSchemas, type BackupEventType } from "./events.ts";
import {
  createLogicalSnapshotWriter,
  createPgDumpWriter,
  RegistryBackupError,
  type RegistrySnapshotWriter,
} from "./registry-backup.ts";
import {
  createBackupRepo,
  type BackupArtifactRow,
  type BackupItemRow,
  type BackupRepo,
  type BackupRunRow,
} from "./repo.ts";
import type {
  BackupArtifactShape,
  BackupItemShape,
  BackupRunShape,
  BackupRunStatus,
  BackupScope,
  BackupTargetKind,
  BackupTrigger,
} from "./schemas.ts";

/**
 * 备份模块共享形状、缺省参数、安全人话表与纯判定函数（设计 P3「shared.ts」；规格 BK-04、BK-12、BK-13）。
 */

export interface BackupTuning {
  autoEnabled: boolean;
  scheduleHour: number;
  scheduleMinute: number;
  keepCount: number;
  registryKeepCount: number;
  staleThresholdHours: number;
  registryEnabled: boolean;
  commandTimeoutMs: number;
  pruneTimeoutMs: number;
  registryTimeoutMs: number;
  shutdownWaitMs: number;
  pathsMax: number;
}

export const DEFAULT_TUNING: Readonly<BackupTuning> = {
  autoEnabled: true,
  scheduleHour: 4,
  scheduleMinute: 33,
  keepCount: 2,
  registryKeepCount: 14,
  staleThresholdHours: 26,
  registryEnabled: true,
  commandTimeoutMs: 10 * 60_000,
  pruneTimeoutMs: 60_000,
  registryTimeoutMs: 5 * 60_000,
  shutdownWaitMs: 2_000,
  pathsMax: DEFAULT_PATHS_MAX,
};

export interface BackupLog {
  info?(info: Record<string, unknown>, message: string): void;
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  debug?(info: Record<string, unknown>, message: string): void;
}

export interface BackupDeps {
  db: Db;
  repo?: BackupRepo;
  eventLog: EventLog;
  allBindings(): Promise<BindingShape[]>;
  projectExists?(projectId: string): Promise<boolean>;
  servers: {
    connectionOf(serverId: string): Promise<Connection | undefined>;
    factsOf(serverId: string): Promise<ServerFacts | undefined>;
  };
  executor: Executor;
  git: GitRunner;
  repoPathOf(projectId: string): string;
  /** 本机注册表快照根目录（对应 BACKUP_ROOT）。 */
  backupRoot: string;
  /** 外部 PostgreSQL 连接串；缺省表示进程内 PGlite 模式。 */
  databaseUrl?: string | undefined;
  /** 可注入本机注册表快照写入器（测试用）。 */
  registryWriter?: RegistrySnapshotWriter | undefined;
  timers?: Timers;
  log?: BackupLog;
  now?: () => Date;
  tuning?: Partial<BackupTuning>;
}

export interface ResolvedBackupDeps extends BackupDeps {
  repo: BackupRepo;
  timers: Timers;
  log: BackupLog;
  now: () => Date;
  tuning: BackupTuning;
  registryWriter: RegistrySnapshotWriter;
}

export interface BackupContext {
  deps: ResolvedBackupDeps;
  now(): Date;
  emit(
    tx: Tx,
    type: BackupEventType,
    subject: string,
    payload: Record<string, unknown>,
    occurredAt: Date,
    traceId?: string | undefined,
  ): Promise<void>;
}

export function resolveBackupDeps(deps: BackupDeps): ResolvedBackupDeps {
  const repo = deps.repo ?? createBackupRepo();
  const now = deps.now ?? ((): Date => new Date());
  const registryWriter =
    deps.registryWriter ??
    (deps.databaseUrl !== undefined && deps.databaseUrl !== ""
      ? createPgDumpWriter(deps.databaseUrl)
      : createLogicalSnapshotWriter(() => repo.exportRegistrySnapshot(deps.db, now())));
  return {
    ...deps,
    repo,
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now,
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
    registryWriter,
  };
}

export function createBackupContext(deps: ResolvedBackupDeps): BackupContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, subject, payload, occurredAt, traceId) {
      const checked = payloadSchemas[type].parse(payload);
      await deps.eventLog.emit(
        {
          type,
          source: "backup",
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

// ---- 纯业务规则判定（规格 BK-12、BK-13） ----

/** 超过新鲜度警线（严格大于 thresholdHours 小时）或无有效份数即判为陈旧（规格 BK-13）。 */
export function isBackupStale(
  count: number,
  latestAt: string,
  now: Date,
  thresholdHours: number,
): boolean {
  if (count <= 0 || latestAt === "") return true;
  const latestMs = Date.parse(latestAt);
  if (!Number.isFinite(latestMs)) return true;
  return now.getTime() - latestMs > thresholdHours * 3_600_000;
}

/** 存在失败记录且最近失败晚于最近成功（或从未成功）即计入失败落点（规格 BK-13）。 */
export function isBindingFailed(latestAt: string, lastFailedAt: string): boolean {
  if (lastFailedAt === "") return false;
  if (latestAt === "") return true;
  const failedMs = Date.parse(lastFailedAt);
  const latestMs = Date.parse(latestAt);
  if (!Number.isFinite(failedMs)) return false;
  if (!Number.isFinite(latestMs)) return true;
  return failedMs > latestMs;
}

/** 一次运行的终态归类（规格 BK-12）。 */
export function classifyRunStatus(
  succeededCount: number,
  failedCount: number,
): "succeeded" | "partial" | "failed" {
  if (failedCount === 0) return "succeeded";
  return succeededCount > 0 ? "partial" : "failed";
}

// ---- 安全人话表（规格 BK-04：绝不含路径、凭据或原始 stderr） ----

export const sentences = {
  declarationMissing: "该绑定未声明数据路径",
  declarationEmpty: "数据声明路径列表为空",
  declarationInvalid: "数据声明格式不合法",
  declarationUnreadable: "无法从工程仓库读取数据声明",
  deployKeyMissing: "平台未配置部署钥匙，无法连接服务器",
  serverUnconfigured: "服务器未配置连接档案或应用根目录",
  pathMissing: "生产侧尚无此路径",
  registryDisabled: "平台本机快照未启用",
  registryFailed: "平台本机快照导出失败",
  interruptedAtBoot: "平台异常重启，中断了上次未完成的备份运行",
  runCrashed: "备份执行过程中发生未预期异常",
  alreadyRunning: "已有一次备份运行正在进行，请等待当前运行完成",
  runNotFound: "没有这次备份运行记录",
  projectNotFound: "没有这个工程",
  bindingNotFound: "没有这条绑定",
} as const;

export function reasonForBackupCode(code: string): string {
  switch (code) {
    case "permission":
      return "目标路径权限不足，无法读取";
    case "kind_mismatch":
      return "声明类型与生产侧实际文件类型不一致";
    case "no_sqlite_tool":
      return "目标服务器缺少 SQLite 备份工具（python3 或 sqlite3）";
    case "no_hash_tool":
      return "目标服务器缺少校验和计算工具";
    case "verify_failed":
      return "备份产物大小或校验和验证失败";
    case "invalid_name":
    case "invalid_kind":
      return "备份参数不合法，已中止该项";
    default:
      return "远端备份输出无法识别";
  }
}

export function reasonForExecutorError(err: unknown): string {
  if (err instanceof ExecutorError) {
    switch (err.kind) {
      case "timed_out":
        return "远端备份命令超时";
      case "unreachable":
        return "无法连接到目标服务器";
      case "auth_rejected":
        return "目标服务器连接鉴权失败";
      case "host_unknown":
        return "目标服务器主机指纹未登记";
      case "host_key_mismatch":
        return "目标服务器主机指纹不匹配";
      case "aborted":
        return "备份命令已中止";
      case "unavailable":
        return "平台连服务器工具不可用";
      case "remote_failed":
        return "远端备份脚本执行失败";
    }
  }
  return "远端备份执行失败";
}

export function reasonForRegistryError(err: unknown): string {
  if (err instanceof RegistryBackupError) return err.humanReason;
  return sentences.registryFailed;
}

export function formatRunSummary(
  succeededCount: number,
  failedCount: number,
  skippedCount: number,
): string {
  return `成功 ${String(succeededCount)} 项，失败 ${String(failedCount)} 项，跳过 ${String(skippedCount)} 项`;
}

// ---- 记录到契约 DTO 的严格映射 ----

export function toRun(row: BackupRunRow): BackupRunShape {
  return {
    id: row.id,
    trigger: row.trigger as BackupTrigger,
    scope: row.scope as BackupScope,
    status: row.status as BackupRunStatus,
    createdById: row.createdById,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt === null ? "" : row.finishedAt.toISOString(),
    succeededCount: row.succeededCount,
    failedCount: row.failedCount,
    skippedCount: row.skippedCount,
    totalBytes: Number(row.totalBytes),
    summary: row.summary,
  };
}

export function toItem(row: BackupItemRow): BackupItemShape {
  return {
    id: row.id,
    bindingId: row.bindingId,
    projectId: row.projectId,
    serverId: row.serverId,
    targetKind: row.targetKind as BackupTargetKind,
    declaredPath: row.declaredPath,
    status: row.status as BackupItemShape["status"],
    sizeBytes: Number(row.sizeBytes),
    artifactId: row.artifactId,
    reason: row.reason,
    finishedAt: row.finishedAt.toISOString(),
  };
}

export function toArtifact(row: BackupArtifactRow): BackupArtifactShape {
  return {
    id: row.id,
    runId: row.runId,
    bindingId: row.bindingId,
    projectId: row.projectId,
    serverId: row.serverId,
    targetKind: row.targetKind as BackupTargetKind,
    declaredPath: row.declaredPath,
    fileName: row.fileName,
    sizeBytes: Number(row.sizeBytes),
    sha256: row.sha256,
    status: row.status as BackupArtifactShape["status"],
    createdAt: row.createdAt.toISOString(),
    prunedAt: row.prunedAt === null ? "" : row.prunedAt.toISOString(),
  };
}

export type { BackupSummary };
