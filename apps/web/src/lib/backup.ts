import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { Outcome } from "./api.ts";
import type { DataMapResponse } from "./data-map.ts";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import type { ProdAdminApp } from "./portal.ts";
import { formatSize } from "./sessions.ts";
import { formatLocalTime } from "./time.ts";

/**
 * 生产管理台「备份运维」面板的契约类型、纯展示函数与错误翻译（规格 BK-18，设计 P3「界面设计」，2026-12-07 W2-P3-FE）。
 * 全部接口形状从生成的 @nexus/api-client 提取，不手写接口路径与响应类型；
 * 备份专属错误码在此翻译，不修改 lib/failure.ts。
 */

type BackupStatusOk = NonNullable<
  paths["/api/v1/backups/status"]["get"]["responses"][200]
>["content"]["application/json"];
type BackupRunsOk = NonNullable<
  paths["/api/v1/backups/runs"]["get"]["responses"][200]
>["content"]["application/json"];
type BackupRunDetailOk = NonNullable<
  paths["/api/v1/backups/runs/{runId}"]["get"]["responses"][200]
>["content"]["application/json"];
type StartBackupOk = NonNullable<
  paths["/api/v1/backups/run"]["post"]["responses"][202]
>["content"]["application/json"];

export type BackupStatus = NonNullable<BackupStatusOk>;
export type BackupScheduleInfo = BackupStatus["schedule"];
export type BackupBindingStatus = BackupStatus["bindings"][number];
export type RegistryBackupStatus = BackupStatus["registry"];
export type BackupRunList = NonNullable<BackupRunsOk>;
export type BackupRun = BackupRunList["runs"][number];
export type BackupRunDetail = NonNullable<BackupRunDetailOk>;
export type BackupItem = BackupRunDetail["items"][number];
export type StartBackupResponse = NonNullable<StartBackupOk>;

/** 备份进行中时轮询间隔：每 3 秒查一次状态与当前运行详情（设计 P3「界面设计」）。 */
export const BACKUP_POLL_MS = 3_000;

/** 备份运行历史默认拉取条数。 */
export const BACKUP_RUNS_LIMIT = 20;

export const backupStatusKey: readonly string[] = ["backup", "status"];
export const backupRunsKey: readonly string[] = ["backup", "runs"];
export const backupRunDetailKey = (runId: string): string[] => ["backup", "runs", runId];

export interface BadgeInfo {
  tone: StatusTone;
  label: string;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** 定时计划一句话（规格 BK-18；设计 P3「界面设计」）。 */
export function formatScheduleLine(schedule: BackupScheduleInfo): string {
  if (!schedule.enabled) return "自动备份已关闭";
  const time = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
  if (schedule.nextRunAt === "") return `每日 ${time} 自动备份`;
  return `每日 ${time} 自动备份 · 下次 ${formatLocalTime(schedule.nextRunAt)}`;
}

/** 单个已部署落点的新鲜度状态徽标（规格 BK-13、BK-18）。 */
export function bindingFreshnessInfo(
  binding: Pick<BackupBindingStatus, "count" | "stale">,
): BadgeInfo {
  if (binding.count === 0) return { tone: "warn", label: "还没有备份" };
  if (binding.stale) return { tone: "warn", label: "超过一天没有备份" };
  return { tone: "ok", label: "正常" };
}

/** 平台本机快照行的新鲜度状态徽标（规格 BK-09、BK-18）。 */
export function registryFreshnessInfo(
  registry: Pick<RegistryBackupStatus, "enabled" | "count" | "stale">,
): BadgeInfo {
  if (!registry.enabled) return { tone: "neutral", label: "已关闭" };
  if (registry.count === 0) return { tone: "warn", label: "还没有备份" };
  if (registry.stale) return { tone: "warn", label: "超过一天没有备份" };
  return { tone: "ok", label: "正常" };
}

/** 已部署落点的份数、最新时刻与产物大小摘要。 */
export function formatBindingSnapshotMeta(
  binding: Pick<BackupBindingStatus, "count" | "latestAt" | "latestSize">,
): string {
  if (binding.count === 0) return "0 份 · 尚无备份产物";
  const parts = [`${String(binding.count)} 份`];
  if (binding.latestAt !== "") parts.push(`最新 ${formatLocalTime(binding.latestAt)}`);
  if (binding.latestSize > 0) parts.push(formatSize(binding.latestSize));
  return parts.join(" · ");
}

/** 平台本机快照的代数、最新时刻与大小摘要。 */
export function formatRegistrySnapshotMeta(
  registry: Pick<RegistryBackupStatus, "count" | "keepCount" | "latestAt" | "latestSize">,
): string {
  const ratio = `${String(registry.count)} / ${String(registry.keepCount)} 代`;
  if (registry.count === 0) return `${ratio} · 尚无快照`;
  const parts = [ratio];
  if (registry.latestAt !== "") parts.push(`最新 ${formatLocalTime(registry.latestAt)}`);
  if (registry.latestSize > 0) parts.push(formatSize(registry.latestSize));
  return parts.join(" · ");
}

/** 有失败记录时的常显失败行（规格 B-050、BK-18）。 */
export function formatFailedLine(lastFailedAt: string): string | null {
  if (lastFailedAt === "") return null;
  return `最近失败：${formatLocalTime(lastFailedAt)}`;
}

const RUN_STATUS_MAP: Record<BackupRun["status"], BadgeInfo> = {
  running: { tone: "neutral", label: "进行中" },
  succeeded: { tone: "ok", label: "成功" },
  partial: { tone: "warn", label: "部分失败" },
  failed: { tone: "fail", label: "失败" },
  interrupted: { tone: "warn", label: "已中断" },
};

export const runStatusInfo = (status: BackupRun["status"]): BadgeInfo => RUN_STATUS_MAP[status];

const ITEM_STATUS_MAP: Record<BackupItem["status"], BadgeInfo> = {
  succeeded: { tone: "ok", label: "成功" },
  failed: { tone: "fail", label: "失败" },
  skipped: { tone: "neutral", label: "跳过" },
};

export const itemStatusInfo = (status: BackupItem["status"]): BadgeInfo => ITEM_STATUS_MAP[status];

export function triggerLabel(trigger: BackupRun["trigger"]): string {
  return trigger === "scheduled" ? "定时" : "手动";
}

export function scopeLabel(scope: BackupRun["scope"]): string {
  switch (scope) {
    case "all":
      return "全部";
    case "projects":
      return "仅工程";
    case "registry":
      return "仅本机快照";
  }
}

export function targetKindLabel(kind: BackupItem["targetKind"]): string {
  switch (kind) {
    case "db":
      return "SQLite 数据库";
    case "file":
      return "文件";
    case "dir":
      return "目录归档";
    case "registry":
      return "本机快照";
  }
}

export function formatRunSummaryText(
  run: Pick<BackupRun, "status" | "summary" | "succeededCount" | "failedCount" | "skippedCount">,
): string {
  if (run.summary !== "") return run.summary;
  if (run.status === "running") return "备份执行中…";
  return `成功 ${String(run.succeededCount)} 项，失败 ${String(run.failedCount)} 项，跳过 ${String(run.skippedCount)} 项`;
}

export interface BackupNameIndex {
  projects: ReadonlyMap<string, string>;
  servers: ReadonlyMap<string, string>;
}

/**
 * 合并生产管理台应用清单与数据地图快照，按编号反查工程名与服务器名。
 * 两者在 all 与 prod 部署面下均挂载（规格 PA-24），不依赖在 prod 下屏蔽的 /api/v1/servers。
 */
export function buildBackupNameIndex(
  apps?: readonly ProdAdminApp[],
  dataMap?: DataMapResponse,
): BackupNameIndex {
  const projects = new Map<string, string>();
  const servers = new Map<string, string>();

  if (apps !== undefined) {
    for (const app of apps) {
      projects.set(app.projectId, app.displayName !== "" ? app.displayName : app.slug);
      if (app.authority !== null && app.authority.serverName !== "") {
        servers.set(app.authority.serverId, app.authority.serverName);
      }
    }
  }

  if (dataMap !== undefined) {
    for (const project of dataMap.projects) {
      if (!projects.has(project.projectId)) {
        projects.set(
          project.projectId,
          project.displayName !== "" ? project.displayName : project.slug,
        );
      }
      for (const location of project.locations) {
        if (location.serverName !== "") {
          servers.set(location.serverId, location.serverName);
        }
      }
    }
  }

  return { projects, servers };
}

const shortId = (id: string): string => id.slice(0, 8);

/** 解析落点或运行明细项的人类可读工程名与服务器名；历史中已删工程/服务器回退短编号。 */
export function resolveTargetNames(
  ids: {
    projectId: string | null;
    serverId: string | null;
    targetKind?: BackupItem["targetKind"];
  },
  index: BackupNameIndex,
): { projectName: string; serverName: string } {
  if (ids.targetKind === "registry") {
    return { projectName: "平台本机快照", serverName: "本机隔离" };
  }
  const projectName =
    ids.projectId === null
      ? "未关联工程"
      : (index.projects.get(ids.projectId) ?? `工程 ${shortId(ids.projectId)}`);
  const serverName =
    ids.serverId === null
      ? "未关联服务器"
      : (index.servers.get(ids.serverId) ?? `服务器 ${shortId(ids.serverId)}`);
  return { projectName, serverName };
}

/** 状态查询的轮询节拍：有在跑任务（后端报告或本页刚触发）时每 3 秒一轮，否则停。 */
export function statusPollInterval(
  outcome: Outcome<BackupStatus> | undefined,
  trackingRunId: string | null,
): number | false {
  if (trackingRunId !== null) return BACKUP_POLL_MS;
  if (outcome?.ok === true && outcome.data.runningRunId !== null) return BACKUP_POLL_MS;
  return false;
}

/** 运行详情查询的轮询节拍：仍处于 running 态时每 3 秒一轮，收场或失败即停。 */
export function runDetailPollInterval(
  outcome: Outcome<BackupRunDetail> | undefined,
): number | false {
  if (outcome?.ok === true && outcome.data.run.status === "running") return BACKUP_POLL_MS;
  return false;
}

/** 从 409 backup_already_running 错误响应体中安全提取当前在跑编号。 */
export function extractRunningRunId(errorBody: unknown): string | null {
  if (typeof errorBody !== "object" || errorBody === null) return null;
  const details = (errorBody as { error?: { details?: unknown } }).error?.details;
  if (typeof details !== "object" || details === null) return null;
  const runningRunId = (details as { runningRunId?: unknown }).runningRunId;
  return typeof runningRunId === "string" && runningRunId !== "" ? runningRunId : null;
}

/**
 * 备份专属错误翻译（规格 BK-05、BK-18）：
 * 409 backup_already_running 翻成常显人话（预期冲突不带请求号），其余回退全站统一翻译（5xx 保留 requestId）。
 */
export function explainBackupFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  if (failure.code === "backup_already_running") {
    return {
      title: "已有一次备份在运行",
      detail: "当前已有一轮备份任务正在执行，请等待本次运行结束后再试。",
    };
  }
  return explainFailure(failure, details);
}
