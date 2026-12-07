import { auditReasonText, backupInfo, kindMismatchLabel, type ProjectData } from "./data-map.ts";
import type { Binding } from "./deploy.ts";
import { displayNameOf, isProjectId, type Project } from "./projects.ts";
import type { ColumnState, Receipt } from "./receipt-inbox.ts";
import type { ProjectState } from "./sessions.ts";

/**
 * 开发者工作台（`/dev`）的纯逻辑与聚合推导（Phase 2A D1，规格 DW-05 至 DW-12，2026-12-07）：
 * 全部形状复用既有契约模块，不手写接口路径或重复定义实体。单元测试见 dev-workbench.test.ts。
 */

/** `/dev` 路由地址栏查询参数。 */
export interface DevWorkbenchSearch {
  project?: string;
}

/** 工程切换轨状态筛选档位（DW-06）。 */
export type WorkbenchFilter = "all" | "working" | "attention";

/** 单个工程在数据地图上的异常/陈旧摘要（DW-05、DW-12）。 */
export interface ProjectDataWarningSummary {
  total: number;
  problemLocations: number;
  pathIssues: number;
  auditIssues: number;
  backupIssues: number;
  reasons: string[];
}

/** 工作台聚合后的单行工程模型（DW-05、DW-06）。 */
export interface WorkbenchProjectRow {
  project: Project;
  sessionState: ProjectState | undefined;
  bindings: readonly Binding[];
  enabledBindings: number;
  unhealthyBindings: number;
  aheadBindings: number;
  dataMap: ProjectData | undefined;
  dataWarnings: ProjectDataWarningSummary;
  unreadReceipts: number;
  conflictSandboxes: number;
  activeSandboxes: number;
  runningChats: number;
  isWorking: boolean;
  needsAttention: boolean;
}

/** 顶部四张态势卡所需的汇总计数（DW-05）。 */
export interface WorkbenchSummary {
  totalProjects: number;
  workingSessions: number;
  runningChats: number;
  activeSandboxes: number;
  conflictSandboxes: number;
  unhealthyBindings: number;
  aheadBindings: number;
  dataWarningProjects: number;
  attentionProjects: number;
}

/** 聚焦区展示的单条近期回执（附是否未读，DW-12）。 */
export interface WorkbenchReceiptItem {
  receipt: Receipt;
  unread: boolean;
}

/** 地址栏 `?project=` 只接收非空字符串；其他类型静默忽略（DW-01、DW-07）。 */
export function parseDevWorkbenchSearch(search: Record<string, unknown>): DevWorkbenchSearch {
  const value = search.project;
  if (typeof value === "string" && value !== "") return { project: value };
  return {};
}

/**
 * 校验并解析当前应选中的工程编号（DW-07、P-11）：
 * 仅当 requested 是合法 UUID 且在当前可见工程清单中存在时采纳；否则静默回落首项（列表空则回 null），
 * 绝不向用户泄露「工程存在但你无权查看」。
 */
export function resolveSelectedProjectId(
  projects: readonly Pick<Project, "id">[],
  requested: string | undefined,
): string | null {
  if (
    requested !== undefined &&
    isProjectId(requested) &&
    projects.some((project) => project.id === requested)
  ) {
    return requested;
  }
  return projects[0]?.id ?? null;
}

/** 启用绑定中视为不健康/不可达/停滞的健康态（DW-05、设计 D1）。 */
export function isUnhealthyBinding(binding: Pick<Binding, "enabled" | "health">): boolean {
  if (!binding.enabled) return false;
  return (
    binding.health === "unhealthy" ||
    binding.health === "unreachable" ||
    binding.health === "stopped"
  );
}

/**
 * 计算单个工程在 `/api/v1/data-map` 下的异常与陈旧告警摘要（DW-05、DW-12）。
 * 仅检查已启用的落点；未声明数据路径（missing/not_deployed）与未接入备份（null）不视作告警。
 */
export function projectDataWarningsOf(
  projectData: ProjectData | undefined,
  now: number = Date.now(),
): ProjectDataWarningSummary {
  const summary: ProjectDataWarningSummary = {
    total: 0,
    problemLocations: 0,
    pathIssues: 0,
    auditIssues: 0,
    backupIssues: 0,
    reasons: [],
  };
  if (projectData === undefined) return summary;

  for (const location of projectData.locations) {
    if (!location.enabled) continue;
    const prefix = location.serverName !== "" ? `${location.serverName}：` : "";

    if (location.problem !== "") {
      summary.problemLocations += 1;
      summary.reasons.push(`${prefix}${location.problem}`);
    }

    if (location.declaration.source === "invalid" || location.declaration.source === "unreadable") {
      summary.problemLocations += 1;
      const fallback =
        location.declaration.source === "invalid" ? "数据声明不合形" : "数据声明读不出来";
      summary.reasons.push(
        `${prefix}${location.declaration.reason !== "" ? location.declaration.reason : fallback}`,
      );
    }

    let locPathIssues = 0;
    for (const entry of location.paths) {
      if (
        entry.state === "missing" ||
        entry.state === "unreadable" ||
        kindMismatchLabel(entry) !== null
      ) {
        locPathIssues += 1;
      }
    }
    if (locPathIssues > 0) {
      summary.pathIssues += locPathIssues;
      summary.reasons.push(`${prefix}${String(locPathIssues)} 处数据路径异常或缺失`);
    }

    if (location.audit.findings.length > 0) {
      summary.auditIssues += location.audit.findings.length;
      summary.reasons.push(
        `${prefix}发现 ${String(location.audit.findings.length)} 个不在代码里的大目录`,
      );
    }
    if (location.audit.reason !== "") {
      summary.auditIssues += 1;
      summary.reasons.push(`${prefix}${auditReasonText(location.audit.reason)}`);
    }

    if (location.backup !== null) {
      const info = backupInfo(location.backup, now);
      if (info.tone === "warn") {
        summary.backupIssues += 1;
        summary.reasons.push(`${prefix}超过一天没有备份`);
      }
      if (info.failedLine !== null) {
        summary.backupIssues += 1;
        summary.reasons.push(`${prefix}${info.failedLine}`);
      }
    }
  }

  summary.total =
    summary.problemLocations + summary.pathIssues + summary.auditIssues + summary.backupIssues;
  return summary;
}

type ReceiptColumnLike = Pick<ColumnState, "loaded" | "items" | "cursor">;

/** 按工程统计两栏回执的未读条数（直接基于全局 useReceiptInbox 状态，零额外请求）。 */
export function unreadReceiptsByProject(
  user: ReceiptColumnLike,
  platform: ReceiptColumnLike,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const column of [user, platform]) {
    if (!column.loaded) continue;
    for (const item of column.items) {
      if (item.seq > column.cursor) {
        counts.set(item.projectId, (counts.get(item.projectId) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/** 筛选出属于指定工程的近期回执（合两栏、按序号倒序取前 limit 条，DW-12）。 */
export function projectReceiptsOf(
  projectId: string,
  user: ReceiptColumnLike,
  platform: ReceiptColumnLike,
  limit: number = 5,
): WorkbenchReceiptItem[] {
  const matched: WorkbenchReceiptItem[] = [];
  for (const column of [user, platform]) {
    for (const receipt of column.items) {
      if (receipt.projectId === projectId) {
        matched.push({ receipt, unread: column.loaded && receipt.seq > column.cursor });
      }
    }
  }
  matched.sort((a, b) => b.receipt.seq - a.receipt.seq);
  return matched.slice(0, Math.max(0, limit));
}

export interface BuildWorkbenchProjectsInput {
  projects: readonly Project[];
  overview: readonly ProjectState[] | undefined;
  bindings: readonly Binding[] | undefined;
  dataMap: readonly ProjectData[] | undefined;
  unreadByProject: ReadonlyMap<string, number>;
  now?: number;
}

/** 把四路全局态势源按可见工程清单合成逐行模型；任一辅助源尚未到或失败时降级展示而不崩溃。 */
export function buildWorkbenchProjects({
  projects,
  overview,
  bindings,
  dataMap,
  unreadByProject,
  now = Date.now(),
}: BuildWorkbenchProjectsInput): WorkbenchProjectRow[] {
  const overviewById = new Map<string, ProjectState>();
  if (overview !== undefined) {
    for (const state of overview) overviewById.set(state.projectId, state);
  }

  const bindingsById = new Map<string, Binding[]>();
  if (bindings !== undefined) {
    for (const binding of bindings) {
      const bucket = bindingsById.get(binding.projectId);
      if (bucket === undefined) bindingsById.set(binding.projectId, [binding]);
      else bucket.push(binding);
    }
  }

  const dataMapById = new Map<string, ProjectData>();
  if (dataMap !== undefined) {
    for (const entry of dataMap) dataMapById.set(entry.projectId, entry);
  }

  return projects.map((project) => {
    const sessionState = overviewById.get(project.id);
    const projectBindings = bindingsById.get(project.id) ?? [];
    let enabledBindings = 0;
    let unhealthyBindings = 0;
    let aheadBindings = 0;
    for (const binding of projectBindings) {
      if (!binding.enabled) continue;
      enabledBindings += 1;
      if (isUnhealthyBinding(binding)) unhealthyBindings += 1;
      if (binding.ahead) aheadBindings += 1;
    }
    const dataEntry = dataMapById.get(project.id);
    const dataWarnings = projectDataWarningsOf(dataEntry, now);
    const unreadReceipts = unreadByProject.get(project.id) ?? 0;
    const conflictSandboxes = sessionState?.conflictSandboxes ?? 0;
    const activeSandboxes = sessionState?.activeSandboxes ?? 0;
    const runningChats = sessionState?.runningChats ?? 0;
    const isWorking =
      sessionState?.session?.status === "running" && sessionState.session.working === true;
    const needsAttention =
      conflictSandboxes > 0 ||
      unhealthyBindings > 0 ||
      aheadBindings > 0 ||
      dataWarnings.total > 0 ||
      unreadReceipts > 0;

    return {
      project,
      sessionState,
      bindings: projectBindings,
      enabledBindings,
      unhealthyBindings,
      aheadBindings,
      dataMap: dataEntry,
      dataWarnings,
      unreadReceipts,
      conflictSandboxes,
      activeSandboxes,
      runningChats,
      isWorking,
      needsAttention,
    };
  });
}

/**
 * 工程切换轨的本地筛选、大小写不敏感搜索与优先级排序（DW-06）：
 * 需关注优先，其次在干活，其余保持工程清单原序。
 */
export function filterWorkbenchProjects(
  rows: readonly WorkbenchProjectRow[],
  filter: WorkbenchFilter,
  query: string,
): WorkbenchProjectRow[] {
  const needle = query.trim().toLowerCase();
  const filtered = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => {
      if (filter === "working" && !row.isWorking) return false;
      if (filter === "attention" && !row.needsAttention) return false;
      if (needle === "") return true;
      const name = displayNameOf(row.project).toLowerCase();
      const slug = row.project.slug.toLowerCase();
      return name.includes(needle) || slug.includes(needle);
    });

  const priority = (row: WorkbenchProjectRow): number => {
    if (row.needsAttention) return 0;
    if (row.isWorking) return 1;
    return 2;
  };

  filtered.sort((a, b) => priority(a.row) - priority(b.row) || a.index - b.index);
  return filtered.map((entry) => entry.row);
}

/** 汇总顶部态势条的全局计数（DW-05）。 */
export function summarizeWorkbench(rows: readonly WorkbenchProjectRow[]): WorkbenchSummary {
  const summary: WorkbenchSummary = {
    totalProjects: rows.length,
    workingSessions: 0,
    runningChats: 0,
    activeSandboxes: 0,
    conflictSandboxes: 0,
    unhealthyBindings: 0,
    aheadBindings: 0,
    dataWarningProjects: 0,
    attentionProjects: 0,
  };
  for (const row of rows) {
    if (row.isWorking) summary.workingSessions += 1;
    summary.runningChats += row.runningChats;
    summary.activeSandboxes += row.activeSandboxes;
    summary.conflictSandboxes += row.conflictSandboxes;
    summary.unhealthyBindings += row.unhealthyBindings;
    summary.aheadBindings += row.aheadBindings;
    if (row.dataWarnings.total > 0) summary.dataWarningProjects += 1;
    if (row.needsAttention) summary.attentionProjects += 1;
  }
  return summary;
}

/**
 * 窄屏（<768px）下工程切换轨的折叠可见集合（DW-18）：
 * 超过 limit（缺省 5）项时保留「当前选中工程 + 其余前 limit-1 项」，返回可见编号集与隐藏条数。
 */
export function collapseRailIds(
  rows: readonly WorkbenchProjectRow[],
  selectedId: string | null,
  limit: number = 5,
): { visibleIds: Set<string>; hiddenCount: number } {
  const safeLimit = Math.max(1, limit);
  if (rows.length <= safeLimit) {
    return { visibleIds: new Set(rows.map((row) => row.project.id)), hiddenCount: 0 };
  }
  const visibleIds = new Set<string>();
  const hasSelected = selectedId !== null && rows.some((row) => row.project.id === selectedId);
  if (hasSelected) visibleIds.add(selectedId);
  for (const row of rows) {
    if (visibleIds.size >= safeLimit) break;
    visibleIds.add(row.project.id);
  }
  return { visibleIds, hiddenCount: rows.length - visibleIds.size };
}
