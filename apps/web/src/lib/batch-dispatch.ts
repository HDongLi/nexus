import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import { avatarOf, displayNameOf, type Project } from "./projects.ts";
import {
  DEDUPE_KEY_MAX_CODEPOINTS,
  TASK_TEXT_MAX_CODEPOINTS,
  type QueuePriority,
} from "./queue.ts";
import { redactedCount } from "./sessions.ts";

type BatchDispatchPost = paths["/api/v1/batch-dispatch"]["post"];

/**
 * `/dev` 多工程批量派单纯逻辑与契约类型推导（Phase 2A D3-FE，规格 BD-12、BD-13，2026-12-07）：
 * 全部请求与响应形状直接从 `@nexus/api-client` 推导；模块专属错误码映射收敛于此，不触碰 `lib/failure.ts`。
 */

/** `POST /api/v1/batch-dispatch` 请求体。 */
export type BatchDispatchRequestBody = NonNullable<
  BatchDispatchPost["requestBody"]
>["content"]["application/json"];

/** `POST /api/v1/batch-dispatch` 成功回体（200）。 */
export type BatchDispatchResponse = NonNullable<
  BatchDispatchPost["responses"][200]
>["content"]["application/json"];

/** 汇总计数（6 键严格对象）。 */
export type BatchDispatchSummary = BatchDispatchResponse["summary"];

/** 逐项结果（5 种 outcome 判别联合）。 */
export type BatchDispatchItem = BatchDispatchResponse["results"][number];

/** 单项结果状态。 */
export type BatchDispatchOutcome = BatchDispatchItem["outcome"];

/** 成功项紧凑任务回执（7 键）。 */
export type BatchTaskSummary = Extract<BatchDispatchItem, { outcome: "created" }>["task"];

/** 单批目标工程上限（与后端 `BATCH_MAX_PROJECTS` 一致，BD-02、BD-12）。 */
export const BATCH_MAX_PROJECTS = 20;

/** 批量派单缺省优先级：低优先级，避免抢占单工程手动任务（BD-06、BD-12）。 */
export const DEFAULT_BATCH_PRIORITY: QueuePriority = "low";

export type BatchDispatchFormField = "projectIds" | "text" | "dedupeKey";

export interface BatchDispatchFormError {
  field: BatchDispatchFormField;
  message: string;
}

export interface BatchDispatchFormInput {
  projectIds: readonly string[];
  text: string;
  priority: QueuePriority;
  dedupeKey: string;
}

/** 按 Unicode 码点计数（四字节字符按 1 计，与后端队列/批量派单同口径）。 */
export function codepointLength(value: string): number {
  return [...value].length;
}

/** 打开对话框时的默认勾选集合：若工作台当前选中工程仍在可见清单中则预选该工程（BD-12）。 */
export function initialSelectedProjectIds(
  projects: readonly Pick<Project, "id">[],
  defaultProjectId: string | null,
): string[] {
  if (defaultProjectId !== null && projects.some((project) => project.id === defaultProjectId)) {
    return [defaultProjectId];
  }
  return [];
}

/** 按显示名或短名大小写不敏感过滤可见工程，保持原序（BD-12）。 */
export function filterBatchProjects(projects: readonly Project[], query: string): Project[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...projects];
  return projects.filter((project) => {
    const name = displayNameOf(project).toLowerCase();
    const slug = project.slug.toLowerCase();
    return name.includes(needle) || slug.includes(needle);
  });
}

/** 切换单个工程的勾选状态；未选且已达上限时保持原集合不变（BD-12）。 */
export function toggleProjectSelection(
  selectedIds: readonly string[],
  projectId: string,
  maxProjects: number = BATCH_MAX_PROJECTS,
): string[] {
  if (selectedIds.includes(projectId)) {
    return selectedIds.filter((id) => id !== projectId);
  }
  if (selectedIds.length >= maxProjects) {
    return [...selectedIds];
  }
  return [...selectedIds, projectId];
}

/** 「选中前 20 个可见」：保留既有勾选并按当前可见顺序补选至上限（BD-12）。 */
export function selectVisibleProjects(
  selectedIds: readonly string[],
  visibleProjects: readonly Pick<Project, "id">[],
  maxProjects: number = BATCH_MAX_PROJECTS,
): string[] {
  const next = [...selectedIds];
  const seen = new Set(next);
  for (const project of visibleProjects) {
    if (next.length >= maxProjects) break;
    if (!seen.has(project.id)) {
      seen.add(project.id);
      next.push(project.id);
    }
  }
  return next;
}

/** 页面提交前先挡一遍的表单校验（BD-02、BD-12），通过返回 null。 */
export function batchDispatchFormError(
  input: Pick<BatchDispatchFormInput, "projectIds" | "text" | "dedupeKey">,
  maxProjects: number = BATCH_MAX_PROJECTS,
): BatchDispatchFormError | null {
  if (input.projectIds.length === 0) {
    return { field: "projectIds", message: "至少选择一个目标工程。" };
  }
  if (input.projectIds.length > maxProjects) {
    return { field: "projectIds", message: `单次最多选择 ${String(maxProjects)} 个工程。` };
  }
  const uniqueIds = new Set(input.projectIds.map((id) => id.toLowerCase()));
  if (uniqueIds.size !== input.projectIds.length) {
    return { field: "projectIds", message: "目标工程编号不能重复。" };
  }
  if (input.text.includes("\u0000")) {
    return { field: "text", message: "任务说明不能包含空字符。" };
  }
  const trimmedText = input.text.trim();
  if (trimmedText === "") {
    return { field: "text", message: "先写要各工程做什么。" };
  }
  if (codepointLength(trimmedText) > TASK_TEXT_MAX_CODEPOINTS) {
    return {
      field: "text",
      message: `任务说明太长：最多 ${String(TASK_TEXT_MAX_CODEPOINTS)} 个字。`,
    };
  }
  if (input.dedupeKey.includes("\u0000")) {
    return { field: "dedupeKey", message: "判重键不能包含空字符。" };
  }
  const trimmedDedupe = input.dedupeKey.trim();
  if (codepointLength(trimmedDedupe) > DEDUPE_KEY_MAX_CODEPOINTS) {
    return {
      field: "dedupeKey",
      message: `判重键太长：最多 ${String(DEDUPE_KEY_MAX_CODEPOINTS)} 个字。`,
    };
  }
  return null;
}

/** 组装发送给接口的严格请求体：修剪说明与判重键，空判重键不带键。 */
export function buildBatchDispatchBody(input: BatchDispatchFormInput): BatchDispatchRequestBody {
  const dedupeKey = input.dedupeKey.trim();
  return {
    projectIds: [...input.projectIds],
    text: input.text.trim(),
    priority: input.priority,
    ...(dedupeKey === "" ? {} : { dedupeKey }),
  };
}

/** 是否需要两步防手滑确认：仅选中 ≥2 个工程时启用（BD-13）。 */
export function needsConfirmDispatch(selectedCount: number): boolean {
  return selectedCount >= 2;
}

/** 提交按钮两态文案与确认态读屏说明（BD-13）。 */
export function dispatchActionLabels(selectedCount: number): {
  idle: string;
  confirm: string;
  confirmTitle: string;
} {
  if (selectedCount <= 0) {
    return {
      idle: "派发任务",
      confirm: "确认派发",
      confirmTitle: "请先选择至少一个目标工程",
    };
  }
  const n = String(selectedCount);
  return {
    idle: `派发到 ${n} 个工程`,
    confirm: `确认派发到 ${n} 个工程`,
    confirmTitle: `将向 ${n} 个工程各自入队一条任务，无法批量撤回`,
  };
}

/**
 * 批量派单失败翻译（BD-13，2026-12-07）：
 * 在 `explainFailure` 之上补充 `batch_dispatch_text_blocked`（422），并保留服务端 `requestId`
 * 供弹窗常显对账（客户端离线 `network_error` 的 `"unknown"` 不回显）。
 */
export function explainBatchDispatchFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  const realRequestId =
    failure.requestId !== "" && failure.requestId !== "unknown" ? failure.requestId : undefined;

  if (failure.code === "batch_dispatch_text_blocked") {
    return {
      title: "批量派单被安检拦下了",
      detail: "内容里有像凭据的东西，本次未向任何工程入队，哪里都没有留下。改写后再试。",
      ...(realRequestId !== undefined ? { requestId: realRequestId } : {}),
    };
  }

  const base = explainFailure(failure, details);
  if (base.requestId === undefined && realRequestId !== undefined) {
    return { ...base, requestId: realRequestId };
  }
  return base;
}

/**
 * 结果摘要条语气（以规格 BD-13 为准，2026-12-07）：
 * 全部目标工程均新入队（零判重、零拦截、零无权、零失败）用 `"success"`，其余用 `"info"`。
 */
export function batchSummaryTone(summary: BatchDispatchSummary): "success" | "info" {
  return summary.created === summary.requested &&
    summary.deduplicated === 0 &&
    summary.blocked === 0 &&
    summary.notFound === 0 &&
    summary.failed === 0
    ? "success"
    : "info";
}

/** 结果摘要标题。 */
export function batchSummaryTitle(summary: BatchDispatchSummary): string {
  if (batchSummaryTone(summary) === "success") {
    return `已向 ${String(summary.created)} 个工程派发任务`;
  }
  if (summary.created === 0 && summary.deduplicated === summary.requested) {
    return `全部 ${String(summary.deduplicated)} 个工程已判重，未新建任务`;
  }
  if (summary.created + summary.deduplicated === 0) {
    return "本次未成功入队任何任务";
  }
  return `批量派单已完成（共 ${String(summary.requested)} 个工程）`;
}

/** 固定 5 项结果计数摘要行（设计 D3）。 */
export function batchSummaryLine(summary: BatchDispatchSummary): string {
  return [
    `已入队 ${String(summary.created)}`,
    `已判重 ${String(summary.deduplicated)}`,
    `安检拦截 ${String(summary.blocked)}`,
    `无权/不存在 ${String(summary.notFound)}`,
    `失败 ${String(summary.failed)}`,
  ].join(" · ");
}

/** 单项状态对应的 StatusBadge 语气与中文词（BD-13）。 */
export function batchOutcomeInfo(outcome: BatchDispatchOutcome): {
  tone: StatusTone;
  label: string;
} {
  switch (outcome) {
    case "created":
      return { tone: "ok", label: "已入队" };
    case "deduplicated":
      return { tone: "neutral", label: "已判重" };
    case "blocked":
      return { tone: "fail", label: "安检拦截" };
    case "not_found":
      return { tone: "fail", label: "无权或不存在" };
    case "failed":
      return { tone: "fail", label: "入队失败" };
  }
}

/** 单项成功记录的脱敏总项数；未脱敏或非新建项回 null。 */
export function batchItemRedactedCount(item: BatchDispatchItem): number | null {
  if (
    item.outcome === "created" &&
    item.inspection !== undefined &&
    item.inspection.hits.length > 0
  ) {
    return redactedCount(item.inspection.hits);
  }
  return null;
}

/** 收到 200 后需要刷新 `["queue", "tasks", projectId]` 缓存的工程编号集合（BD-13）。 */
export function queueRefreshProjectIds(results: readonly BatchDispatchItem[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of results) {
    if (item.outcome !== "created" && item.outcome !== "deduplicated") continue;
    if (!seen.has(item.projectId)) {
      seen.add(item.projectId);
      ids.push(item.projectId);
    }
  }
  return ids;
}

/** 按工程编号解析展示名、短名与头像字；未在当前清单中时回退编号。 */
export function projectLabelOf(
  projectId: string,
  projectMap: ReadonlyMap<string, Project>,
): { name: string; slug: string | null; letter: string } {
  const project = projectMap.get(projectId);
  if (project === undefined) {
    return { name: projectId, slug: null, letter: "?" };
  }
  return {
    name: displayNameOf(project),
    slug: project.slug,
    letter: avatarOf(project),
  };
}
