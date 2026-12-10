import type { StatusTone } from "@nexus/ui-kit";
import type { ProjectData } from "./data-map.ts";
import type { Binding } from "./deploy.ts";
import { projectDataWarningsOf, type ProjectDataWarningSummary } from "./dev-workbench-warnings.ts";
import { displayNameOf, isProjectId, type Project } from "./projects.ts";
import type { ColumnState, Receipt } from "./receipt-inbox.ts";
import { overviewDot, type ProjectState } from "./sessions.ts";

export { projectDataWarningsOf, type ProjectDataWarningSummary };

/** 工作台双通道标识：通道一管「探索与问答」，通道二管「施工工位」（2026-12-10 T-0114 设计 1B §1.2）。 */
export type DevChannel = "ask" | "build";

/** `/dev` 路由地址栏查询参数（设计 1B §1.2）。 */
export interface DevWorkbenchSearch {
  project?: string;
  channel?: DevChannel;
  session?: string;
  sandbox?: string;
}

export type WorkbenchFilter = "all" | "working" | "attention";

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

export interface WorkbenchReceiptItem {
  receipt: Receipt;
  unread: boolean;
}

/** 解析 `/dev` 四键查询参数；空串与词表外取值静默忽略（设计 1B §1.2）。 */
export function parseDevWorkbenchSearch(search: Record<string, unknown>): DevWorkbenchSearch {
  const out: DevWorkbenchSearch = {};
  if (typeof search.project === "string" && search.project !== "") out.project = search.project;
  if (search.channel === "ask" || search.channel === "build") out.channel = search.channel;
  if (typeof search.session === "string" && search.session !== "") out.session = search.session;
  if (typeof search.sandbox === "string" && search.sandbox !== "") out.sandbox = search.sandbox;
  return out;
}

/** 解析当前激活通道：显式 channel 优先；带了 sandbox 深链时落入 build，其余缺省 ask（设计 1B §1.2）。 */
export function resolveDevChannel(search: DevWorkbenchSearch): DevChannel {
  if (search.channel === "ask" || search.channel === "build") return search.channel;
  if (search.sandbox !== undefined && search.sandbox !== "") return "build";
  return "ask";
}

/** 仅当 requested 是合法 UUID 且在当前可见工程清单中存在时采纳；否则静默回落首项（DW-07、P-11）。 */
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

export function isUnhealthyBinding(binding: Pick<Binding, "enabled" | "health">): boolean {
  if (!binding.enabled) return false;
  return (
    binding.health === "unhealthy" ||
    binding.health === "unreachable" ||
    binding.health === "stopped"
  );
}

/** 综合线上部署绑定健康态与主会话/沙盒活跃态的工程运行健康灯号（设计 1B §2.1）。 */
export function projectHealthBadge(row: WorkbenchProjectRow): { tone: StatusTone; label: string } {
  if (row.unhealthyBindings > 0) return { tone: "fail", label: "线上异常" };
  if (row.conflictSandboxes > 0) return { tone: "fail", label: "沙盒冲突" };
  if (row.isWorking) return { tone: "warn", label: "在干活" };
  if (row.enabledBindings > 0) {
    const enabled = row.bindings.filter((b) => b.enabled);
    if (enabled.some((b) => b.health === "healthy")) return { tone: "ok", label: "线上健康" };
    if (enabled.some((b) => b.health === "unknown")) return { tone: "warn", label: "探测异常" };
  }
  return overviewDot({ session: row.sessionState?.session ?? null });
}

type ReceiptColumnLike = Pick<ColumnState, "loaded" | "items" | "cursor">;

export function unreadReceiptsByProject(
  user: ReceiptColumnLike,
  platform: ReceiptColumnLike,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const column of [user, platform]) {
    if (!column.loaded) continue;
    for (const item of column.items) {
      if (item.seq > column.cursor)
        counts.set(item.projectId, (counts.get(item.projectId) ?? 0) + 1);
    }
  }
  return counts;
}

export function projectReceiptsOf(
  projectId: string,
  user: ReceiptColumnLike,
  platform: ReceiptColumnLike,
  limit?: number,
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
  return limit === undefined ? matched : matched.slice(0, Math.max(0, limit));
}

export interface BuildWorkbenchProjectsInput {
  projects: readonly Project[];
  overview: readonly ProjectState[] | undefined;
  bindings: readonly Binding[] | undefined;
  dataMap: readonly ProjectData[] | undefined;
  unreadByProject: ReadonlyMap<string, number>;
  now?: number;
}

export function buildWorkbenchProjects({
  projects,
  overview,
  bindings,
  dataMap,
  unreadByProject,
  now = Date.now(),
}: BuildWorkbenchProjectsInput): WorkbenchProjectRow[] {
  const overviewById = new Map<string, ProjectState>();
  for (const state of overview ?? []) overviewById.set(state.projectId, state);
  const bindingsById = new Map<string, Binding[]>();
  for (const binding of bindings ?? []) {
    const bucket = bindingsById.get(binding.projectId);
    if (bucket === undefined) bindingsById.set(binding.projectId, [binding]);
    else bucket.push(binding);
  }
  const dataMapById = new Map<string, ProjectData>();
  for (const entry of dataMap ?? []) dataMapById.set(entry.projectId, entry);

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
      return (
        displayNameOf(row.project).toLowerCase().includes(needle) ||
        row.project.slug.toLowerCase().includes(needle)
      );
    });
  const priority = (row: WorkbenchProjectRow): number =>
    row.needsAttention ? 0 : row.isWorking ? 1 : 2;
  filtered.sort((a, b) => priority(a.row) - priority(b.row) || a.index - b.index);
  return filtered.map((entry) => entry.row);
}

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
  if (selectedId !== null && rows.some((row) => row.project.id === selectedId)) {
    visibleIds.add(selectedId);
  }
  for (const row of rows) {
    if (visibleIds.size >= safeLimit) break;
    visibleIds.add(row.project.id);
  }
  return { visibleIds, hiddenCount: rows.length - visibleIds.size };
}
