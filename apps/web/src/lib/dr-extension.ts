import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { Outcome } from "./api.ts";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import { formatSize } from "./sessions.ts";
import { formatLocalTime } from "./time.ts";

/**
 * 生产管理台「异地容灾」与「存活监控」可选扩展面板的契约类型、纯展示函数与错误翻译
 * （规格 DR-19；设计 P6 §4，2026-12-07 W5-P6-FE）。
 * 全部接口形状从生成的 @nexus/api-client 提取，不手写接口路径与响应类型；
 * 扩展专属错误码（dr_already_running / dr_no_artifacts）在此翻译，不修改 lib/failure.ts。
 */

type CapabilitiesOk = NonNullable<
  paths["/api/v1/extensions/capabilities"]["get"]["responses"][200]
>["content"]["application/json"];
type DrStatusOk = NonNullable<
  paths["/api/v1/dr/status"]["get"]["responses"][200]
>["content"]["application/json"];
type DrRunsOk = NonNullable<
  paths["/api/v1/dr/runs"]["get"]["responses"][200]
>["content"]["application/json"];
type DrRunDetailOk = NonNullable<
  paths["/api/v1/dr/runs/{runId}"]["get"]["responses"][200]
>["content"]["application/json"];
type StartDrRunOk = NonNullable<
  paths["/api/v1/dr/runs"]["post"]["responses"][202]
>["content"]["application/json"];
type StartDrRunBody = NonNullable<
  paths["/api/v1/dr/runs"]["post"]["requestBody"]
>["content"]["application/json"];
type UptimeStatusOk = NonNullable<
  paths["/api/v1/extensions/uptime/status"]["get"]["responses"][200]
>["content"]["application/json"];

export type ExtensionCapabilities = NonNullable<CapabilitiesOk>;
export type CapabilityEntry = ExtensionCapabilities["dr"];
export type DrStatus = NonNullable<DrStatusOk>;
export type DrTargetSummary = DrStatus["target"];
export type DrRunList = NonNullable<DrRunsOk>;
export type DrRun = DrRunList["runs"][number];
export type DrRunDetail = NonNullable<DrRunDetailOk>;
export type DrItem = DrRunDetail["items"][number];
export type StartDrRunRequest = NonNullable<StartDrRunBody>;
export type StartDrRunResponse = NonNullable<StartDrRunOk>;
export type UptimeStatus = NonNullable<UptimeStatusOk>;
export type UptimeSummary = UptimeStatus["summary"];
export type UptimeMonitorItem = UptimeStatus["monitors"][number];

/** 推送进行中时轮询间隔：每 3 秒查一次状态、历史与当前运行详情（规格 DR-19；设计 P6 §4.2）。 */
export const DR_POLL_MS = 3_000;

/** 推送历史默认拉取条数。 */
export const DR_RUNS_LIMIT = 20;

/** 能力发现接口的客户端新鲜期（毫秒，设计 P6 §4.1）。 */
export const CAPABILITIES_STALE_MS = 60_000;

export const extensionCapabilitiesKey: readonly string[] = ["dr-extension", "capabilities"];
export const drStatusKey: readonly string[] = ["dr-extension", "dr", "status"];
export const drRunsKey: readonly string[] = ["dr-extension", "dr", "runs"];
export const drRunDetailKey = (runId: string): string[] => ["dr-extension", "dr", "runs", runId];
export const uptimeStatusKey: readonly string[] = ["dr-extension", "uptime", "status"];

export interface BadgeInfo {
  tone: StatusTone;
  label: string;
}

export interface DrProgressSnapshot {
  completed: number;
  total: number;
  max: number;
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
}

/** 脱敏对象存储目标摘要（绝不含凭据、端点 URL 或内网地址）。 */
export function formatDrTargetSummary(target: DrTargetSummary): string {
  return `${target.provider} · ${target.bucket} · ${target.region} · ${target.prefix}`;
}

function formatStaleThresholdText(hours: number): string {
  if (hours >= 24 && hours % 24 === 0) {
    return `超过 ${String(hours / 24)} 天未推送`;
  }
  return `超过 ${String(hours)} 小时未推送`;
}

/** 异地容灾新鲜度徽标（规格 DR-13、DR-19；设计 P6 §4.2）。 */
export function drFreshnessInfo(
  status: Pick<DrStatus, "lastSucceededAt" | "stale" | "staleThresholdHours">,
): BadgeInfo {
  if (status.lastSucceededAt === "") {
    return { tone: "warn", label: "尚未推送" };
  }
  if (status.stale) {
    return { tone: "warn", label: formatStaleThresholdText(status.staleThresholdHours) };
  }
  return { tone: "ok", label: `已同步 · ${formatLocalTime(status.lastSucceededAt)}` };
}

/** 有新本地备份产物待手动推送时的提醒徽标（规格 DR-09、DR-19）。 */
export function drPendingBadgeInfo(
  status: Pick<DrStatus, "hasNewerBackup" | "pendingArtifactCount">,
): BadgeInfo | null {
  if (!status.hasNewerBackup) return null;
  if (status.pendingArtifactCount > 0) {
    return { tone: "warn", label: `有 ${String(status.pendingArtifactCount)} 份新备份待推送` };
  }
  return { tone: "warn", label: "有新备份待推送" };
}

/**
 * 失败常显行（设计 P6 §4.2）：
 * 仅当存在失败记录且（从未成功过或最近一次失败晚于最近一次成功）时常显。
 */
export function drFailedWarningLine(
  status: Pick<DrStatus, "lastFailedAt" | "lastSucceededAt">,
): string | null {
  if (status.lastFailedAt === "") return null;
  if (status.lastSucceededAt === "") {
    return `最近失败：${formatLocalTime(status.lastFailedAt)}`;
  }
  const failedMs = Date.parse(status.lastFailedAt);
  const succeededMs = Date.parse(status.lastSucceededAt);
  const isNewer =
    Number.isFinite(failedMs) && Number.isFinite(succeededMs)
      ? failedMs > succeededMs
      : status.lastFailedAt > status.lastSucceededAt;
  return isNewer ? `最近失败：${formatLocalTime(status.lastFailedAt)}` : null;
}

/** 计算实时推送进度，用于原生语义 <progress>（零行内 style=）与文案展示。 */
export function drRunProgress(
  run: Pick<DrRun, "completedItems" | "totalItems" | "uploadedBytes" | "totalBytes">,
): DrProgressSnapshot {
  const total = Math.max(0, run.totalItems);
  const completed = total === 0 ? 0 : Math.min(total, Math.max(0, run.completedItems));
  const max = Math.max(1, total);
  const percent = total === 0 ? 0 : Math.min(100, Math.round((completed / total) * 100));
  const totalBytes = Math.max(0, run.totalBytes);
  const uploadedBytes = Math.max(0, run.uploadedBytes);
  return { completed, total, max, percent, uploadedBytes, totalBytes };
}

/** 推送进行中的一行量化进度文案（设计 P6 §4.2）。 */
export function formatDrProgressLine(
  run: Pick<DrRun, "completedItems" | "totalItems" | "uploadedBytes" | "totalBytes">,
): string {
  const progress = drRunProgress(run);
  return (
    `已完成 ${String(progress.completed)} / ${String(progress.total)} 项（${String(progress.percent)}%）` +
    ` · 已上传 ${formatSize(progress.uploadedBytes)} / ${formatSize(progress.totalBytes)}`
  );
}

const DR_RUN_STATUS_MAP: Record<DrRun["status"], BadgeInfo> = {
  running: { tone: "neutral", label: "进行中" },
  succeeded: { tone: "ok", label: "成功" },
  partial: { tone: "warn", label: "部分失败" },
  failed: { tone: "fail", label: "失败" },
  interrupted: { tone: "warn", label: "已中断" },
};

export const drRunStatusInfo = (status: DrRun["status"]): BadgeInfo => DR_RUN_STATUS_MAP[status];

const DR_ITEM_STATUS_MAP: Record<DrItem["status"], BadgeInfo> = {
  succeeded: { tone: "ok", label: "成功" },
  failed: { tone: "fail", label: "失败" },
  skipped: { tone: "neutral", label: "跳过" },
};

export const drItemStatusInfo = (status: DrItem["status"]): BadgeInfo => DR_ITEM_STATUS_MAP[status];

export function drTargetKindLabel(kind: DrItem["targetKind"]): string {
  switch (kind) {
    case "db":
      return "SQLite 数据库";
    case "file":
      return "文件";
    case "dir":
      return "目录归档";
  }
}

export function formatDrRunSummaryText(
  run: Pick<DrRun, "status" | "summary" | "succeededCount" | "failedCount" | "skippedCount">,
): string {
  if (run.summary !== "") return run.summary;
  if (run.status === "running") return "容灾推送进行中…";
  return `成功 ${String(run.succeededCount)} 项，跳过 ${String(run.skippedCount)} 项，失败 ${String(run.failedCount)} 项`;
}

/** 容灾状态查询的轮询节拍：有在跑推送时每 3 秒一轮，否则停。 */
export function drStatusPollInterval(
  outcome: Outcome<DrStatus> | undefined,
  trackingRunId: string | null,
): number | false {
  if (trackingRunId !== null) return DR_POLL_MS;
  if (outcome?.ok === true && outcome.data.runningRunId !== null) return DR_POLL_MS;
  return false;
}

/** 单次推送详情查询的轮询节拍：仍处于 running 态时每 3 秒一轮，收场或失败即停。 */
export function drRunDetailPollInterval(outcome: Outcome<DrRunDetail> | undefined): number | false {
  if (outcome?.ok === true && outcome.data.run.status === "running") return DR_POLL_MS;
  return false;
}

/** 从 409 dr_already_running 错误响应体中安全提取当前在跑编号。 */
export function extractDrRunningRunId(errorBody: unknown): string | null {
  if (typeof errorBody !== "object" || errorBody === null) return null;
  const details = (errorBody as { error?: { details?: unknown } }).error?.details;
  if (typeof details !== "object" || details === null) return null;
  const runningRunId = (details as { runningRunId?: unknown }).runningRunId;
  return typeof runningRunId === "string" && runningRunId !== "" ? runningRunId : null;
}

/**
 * 定制扩展专属错误翻译（规格 DR-10、DR-19；设计 P6 §4.2）：
 * 409 dr_already_running / dr_no_artifacts 为预期冲突，翻成常显人话且不带请求号；
 * 其余回退全站统一翻译 explainFailure（5xx 保留 requestId）。
 */
export function explainDrExtensionFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  if (failure.code === "dr_already_running") {
    return {
      title: "已有一次异地容灾推送在运行",
      detail: "当前已有一轮推云任务正在执行，请等待本次运行结束后再试。",
    };
  }
  if (failure.code === "dr_no_artifacts") {
    return {
      title: "当前没有可推送的工程备份",
      detail: "请先在上方「备份运维」完成至少一次工程数据备份，再手动推送至异地对象存储。",
    };
  }
  return explainFailure(failure, details);
}

const UPTIME_MONITOR_STATUS_MAP: Record<UptimeMonitorItem["status"], BadgeInfo> = {
  up: { tone: "ok", label: "正常" },
  down: { tone: "fail", label: "异常" },
  pending: { tone: "warn", label: "待定" },
  maintenance: { tone: "warn", label: "维护" },
  unknown: { tone: "neutral", label: "未知" },
};

export const uptimeMonitorStatusInfo = (status: UptimeMonitorItem["status"]): BadgeInfo =>
  UPTIME_MONITOR_STATUS_MAP[status];

const UPTIME_STATE_MAP: Record<UptimeStatus["state"], BadgeInfo> = {
  ok: { tone: "ok", label: "实时" },
  degraded: { tone: "warn", label: "缓存降级" },
  unavailable: { tone: "fail", label: "暂不可达" },
};

export const uptimeStateInfo = (state: UptimeStatus["state"]): BadgeInfo => UPTIME_STATE_MAP[state];

/** 格式化 24 小时可用率（百分比两位小数，缺失显示破折号）。 */
export function formatUptimePercent(uptime24h: number | null): string {
  if (uptime24h === null || !Number.isFinite(uptime24h)) return "—";
  const clamped = Math.min(100, Math.max(0, uptime24h));
  return `${clamped.toFixed(2)}%`;
}

/** 格式化最近探测延迟（非负整数毫秒，缺失显示破折号）。 */
export function formatPingMs(pingMs: number | null): string {
  if (pingMs === null || !Number.isFinite(pingMs)) return "—";
  return `${String(Math.max(0, Math.round(pingMs)))} ms`;
}
