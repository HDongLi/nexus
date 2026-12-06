import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import { formatSize } from "./sessions.ts";
import { formatLocalTime } from "./time.ts";

/**
 * 数据地图页的形状与展示逻辑（设计 13「数据地图页」，规格 DM-50 到 DM-64，2026-12-06 T-0098）。
 * 所有接口形状从生成的契约提取，不手写路径和类型（DM-60）。纯函数集中在这里，表驱动单元测试见 data-map.test.ts。
 */

type DataMapOk = NonNullable<
  paths["/api/v1/data-map"]["get"]["responses"][200]
>["content"]["application/json"];

export type DataMapResponse = NonNullable<DataMapOk>;
export type ProjectData = DataMapResponse["projects"][number];
export type Authority = ProjectData["authority"];
export type DataLocation = ProjectData["locations"][number];
export type Declaration = DataLocation["declaration"];
export type DataPath = Declaration["paths"][number];
export type DataState = DataLocation["paths"][number];
export type Sidecars = NonNullable<DataState["sidecars"]>;
export type Audit = DataLocation["audit"];
export type BackupSummary = NonNullable<DataLocation["backup"]>;

/** 页面开着时的轮询间隔：15 秒一轮（规格 DM-62）。 */
export const DATA_MAP_POLL_MS = 15_000;

/** 备份新鲜度的警线：26 小时（规格 DM-51，生产面备份视图同线）。 */
export const BACKUP_STALE_MS = 26 * 60 * 60 * 1000;

/** 页脚那一句（规格「明确不做的」最后一条）：明确边界，不把工程备份当成平台库备份。 */
export const BACKUP_FOOTNOTE = "这里说的备份只是工程的数据，不含平台自己的库和登记文件";

/** 全站字节数走 sessions.ts 的 formatSize（2026-12-04 review-09b 口径③：KB/MB/GB 1024 进位一支函数）。 */
export const formatBytes = (bytes: number): string => formatSize(bytes);

/** 工程卡的标题：显示名优先，空则短名（设计 13「数据地图页」）。 */
export function projectTitleOf(project: Pick<ProjectData, "displayName" | "slug">): string {
  return project.displayName !== "" ? project.displayName : project.slug;
}

/**
 * 多久前（规格 DM-35、DM-61、DM-64）：给「多久前改的」和「以下是 X 前量到的」用。
 * 空串或非法时间回空串；不到 1 分钟写「不到 1 分钟前」，整句拼出来通顺。
 */
export function formatAgo(iso: string, now: number = Date.now()): string {
  if (iso === "") return "";
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "不到 1 分钟前";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} 小时前`;
  const days = Math.floor(hours / 24);
  return `${String(days)} 天前`;
}

/**
 * 工程卡抬头里的权威库那一句话（设计 13「数据地图页」、规格 DM-21、DM-61）：
 * 四种情形各一句，不把「看不见那台服务器」说成「没有权威库」。
 */
export function authorityLine(project: Pick<ProjectData, "authority" | "locations">): string {
  if (project.authority.state === "single") {
    return project.authority.serverName !== ""
      ? `权威库：${project.authority.serverName}`
      : "权威库：在你看不见的一台服务器上";
  }
  return project.locations.length > 0 ? "还没有发成过" : "还没有绑定服务器";
}

/** 落点块第一行的发成提交摘要（提交前七位加时间，或还没发成过）。 */
export function deploySummary(location: Pick<DataLocation, "deployedCommit" | "deployedAt">): {
  shortCommit: string;
  text: string;
} {
  if (location.deployedCommit === "") return { shortCommit: "", text: "还没有发成过" };
  const shortCommit = location.deployedCommit.slice(0, 7);
  const time = location.deployedAt !== "" ? ` · ${formatLocalTime(location.deployedAt)}` : "";
  return { shortCommit, text: `发成 ${shortCommit}${time}` };
}

/**
 * 落点块第二行：量于何时，或没量到的原因（规格 DM-35、DM-61）。
 * 之前量成过、这一轮连不上时保留旧路径并常显原因加「以下是 X 前量到的」。
 */
export function measureLine(
  location: Pick<DataLocation, "problem" | "measuredAt">,
  now: number = Date.now(),
): { tone: "warn" | "neutral"; text: string } {
  if (location.problem !== "") {
    if (location.measuredAt !== "") {
      const ago = formatAgo(location.measuredAt, now);
      return {
        tone: "warn",
        text:
          ago !== ""
            ? `${location.problem}，以下是 ${ago}量到的`
            : `${location.problem}，以下是上次量到的`,
      };
    }
    return { tone: "warn", text: location.problem };
  }
  if (location.measuredAt !== "") {
    return { tone: "neutral", text: `量于 ${formatLocalTime(location.measuredAt)}` };
  }
  return { tone: "neutral", text: "还没有量到" };
}

/**
 * 落点里的声明那一句（设计 13「数据地图页」、review-13 移交项）：
 * - missing 与空声明不是错误；
 * - invalid 用错误色；
 * - unreadable 用警示色并照实带 reason（发成过还没落行的几秒也是借 unreadable 显示「还没有量到这一处…」）；
 * - deployed 且有路径时返回 null，直接画路径表。
 */
export function declarationInfo(
  declaration: Pick<Declaration, "source" | "paths" | "reason">,
): { tone: StatusTone; text: string } | null {
  switch (declaration.source) {
    case "deployed":
      return declaration.paths.length === 0
        ? { tone: "neutral", text: "这一版没有声明数据路径" }
        : null;
    case "missing":
      return { tone: "neutral", text: "这一版没有声明数据路径" };
    case "invalid":
      // 2026-12-06 审查回归：后端 sentences.ts 已回完整人话（如「这一版的数据声明不合形」），不再叠前缀。
      return {
        tone: "fail",
        text: declaration.reason !== "" ? declaration.reason : "这一版的数据声明不合形",
      };
    case "unreadable":
      return {
        tone: "warn",
        text: declaration.reason !== "" ? declaration.reason : "声明读不出来，下一轮再试",
      };
    case "not_deployed":
      return { tone: "neutral", text: "还没有发成过" };
  }
}

/**
 * 审计没量成的提示句（2026-12-06 审查回归）：
 * 后端 sentences.ts 已带「完整性检查…」前缀时直接照显，避免拼出重复前缀；其余短因补上前导语。
 */
export function auditReasonText(reason: string): string {
  if (reason === "") return "";
  return reason.startsWith("完整性检查") ? reason : `完整性检查没量成：${reason}`;
}

/** 一条路径的在不在状态（DM-34、DM-61）：三种样子，「量不到」绝不当成「不存在」。 */
export function pathStateInfo(state: DataState["state"]): { tone: StatusTone; label: string } {
  switch (state) {
    case "present":
      return { tone: "ok", label: "在" };
    case "missing":
      return { tone: "neutral", label: "不在" };
    case "unreadable":
      return { tone: "warn", label: "量不到" };
  }
}

/** 实际形态和声明不一致时的标记（规格 DM-32、DM-61）。只有存在时才比。 */
export function kindMismatchLabel(
  entry: Pick<DataState, "state" | "kind" | "isDir">,
): string | null {
  if (entry.state !== "present") return null;
  if (entry.kind === "file" && entry.isDir) return "实际是目录";
  if (entry.kind === "dir" && !entry.isDir) return "实际是文件";
  return null;
}

/** 库文件的三个侧车（预写日志、共享内存、回滚日志）：有才写，空则返回空串。 */
export function sidecarsLine(sidecars: DataState["sidecars"]): string {
  if (sidecars === null) return "";
  const parts: string[] = [];
  if (sidecars.wal !== null) parts.push(`预写日志 ${formatBytes(sidecars.wal.size)}`);
  if (sidecars.shm !== null) parts.push(`共享内存 ${formatBytes(sidecars.shm.size)}`);
  if (sidecars.journal !== null) parts.push(`回滚日志 ${formatBytes(sidecars.journal.size)}`);
  return parts.join("、");
}

/**
 * 备份一行（规格 DM-50、DM-51）：
 * - null 是「未接入备份」，不是「没有备份」；
 * - count 为 0 是「还没有备份」；
 * - 超过 26 小时换成警示色并写「超过一天没有备份」；
 * - 有失败时刻另起一行常显「最近一次备份失败：<时间>」。
 */
export function backupInfo(
  backup: BackupSummary | null,
  now: number = Date.now(),
): { tone: StatusTone; text: string; failedLine: string | null } {
  if (backup === null) return { tone: "neutral", text: "未接入备份", failedLine: null };
  const failedLine =
    backup.lastFailedAt !== "" ? `最近一次备份失败：${formatLocalTime(backup.lastFailedAt)}` : null;
  if (backup.count === 0) return { tone: "neutral", text: "还没有备份", failedLine };
  if (backup.latestAt === "") {
    return { tone: "neutral", text: `${String(backup.count)} 份`, failedLine };
  }
  const latestMs = Date.parse(backup.latestAt);
  const stale = !Number.isNaN(latestMs) && now - latestMs > BACKUP_STALE_MS;
  const formatted = formatLocalTime(backup.latestAt);
  if (stale) {
    return {
      tone: "warn",
      text: `${String(backup.count)} 份 · 最新 ${formatted}（超过一天没有备份）`,
      failedLine,
    };
  }
  return {
    tone: "ok",
    text: `${String(backup.count)} 份 · 最新 ${formatted}`,
    failedLine,
  };
}
