import type { paths } from "@nexus/api-client";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { isProjectId, type ProjectDetail } from "./projects.ts";
import type { Sandbox } from "./sessions.ts";

type TasksOk = NonNullable<
  paths["/api/v1/projects/{projectId}/queue/tasks"]["get"]["responses"][200]
>["content"]["application/json"];
type EnqueueOk = NonNullable<
  paths["/api/v1/projects/{projectId}/queue/tasks"]["post"]["responses"][201]
>["content"]["application/json"];
type ReceiptsOk = NonNullable<
  paths["/api/v1/receipts"]["get"]["responses"][200]
>["content"]["application/json"];

/**
 * 队列页的取数与展示逻辑（设计 05「页面」，2026-11-29）：形状全部来自生成的契约（规格 Q-56），
 * 这里不手写接口路径和类型。纯函数集中在上半段，单元测试也在这里；下半段是翻页取回执和进门的判定。
 */

/** 一条任务：恰好十六个键（规格 Q-01）。 */
export type QueueTask = NonNullable<TasksOk>["tasks"][number];

/** 任务清单接口的成功回体。 */
export type QueueTaskList = NonNullable<TasksOk>;

/** 入队的成功体：201 是新建；判重命中回 200 带已有的那条，形状相同（规格 Q-12）。 */
export type EnqueueResult = NonNullable<EnqueueOk>;

/** 安检结论：只在脱敏时带（规格 Q-09，编排者 2026-11-29 改判进成功体）。 */
export type QueueInspection = NonNullable<EnqueueOk>["inspection"];

/** 一处安检命中：类型和次数。 */
export type InspectionHit = NonNullable<QueueInspection>["hits"][number];

/** 一份回执：代理交给平台的报告（规格 A-61）。 */
export type Receipt = NonNullable<ReceiptsOk>["receipts"][number];

/** 回执清单的一页：清单、这批最后的序号、后面还有没有。 */
export type ReceiptPage = NonNullable<ReceiptsOk>;

export type QueueStatus = QueueTask["status"];
export type QueuePriority = QueueTask["priority"];

/** 任务说明 1 到 20000 个码点，判重键 1 到 128 个码点（规格 Q-08、Q-12）。页面先挡一遍，服务器仍把关。 */
export const TASK_TEXT_MAX_CODEPOINTS = 20_000;
export const DEDUPE_KEY_MAX_CODEPOINTS = 128;

/** 三档优先级（规格 Q-11）与给人看的词；缺省是 normal。 */
export const PRIORITY_OPTIONS: readonly QueuePriority[] = ["low", "normal", "high"];
export const PRIORITY_LABELS: Record<QueuePriority, string> = {
  low: "低",
  normal: "普通",
  high: "高",
};

/**
 * 六个状态给人看的一对：色和词（规格 Q-13 的六个状态）。
 * 灰是还没轮到、也收了场；琥珀色是机器在干活；红色是「要人来看一眼」——等人（要裁决、停了没交回执）
 * 和失败都是；绿色是完成。圆点不是唯一的提示，词说清楚（ui-kit StatusBadge 的约定）。
 */
export function taskStatusInfo(status: QueueStatus): {
  tone: "ok" | "warn" | "fail" | "neutral";
  label: string;
} {
  switch (status) {
    case "queued":
      return { tone: "neutral", label: "排队" };
    case "running":
      return { tone: "warn", label: "在跑" };
    case "waiting":
      return { tone: "fail", label: "等人" };
    case "done":
      return { tone: "ok", label: "完成" };
    case "failed":
      return { tone: "fail", label: "失败" };
    case "canceled":
      return { tone: "neutral", label: "已取消" };
  }
}

/** 在途：排队、在跑、等人三种没收场的（规格「术语」）。 */
export function isOpenTask(task: Pick<QueueTask, "status">): boolean {
  return task.status === "queued" || task.status === "running" || task.status === "waiting";
}

/**
 * 清单分成「在途」和「最近收场」两块。次序不动：清单的次序就是真实处境，后端已经排好（规格 Q-16），
 * 页面只按状态挑，不自己排。
 */
export function splitTasks(tasks: readonly QueueTask[]): {
  open: QueueTask[];
  finished: QueueTask[];
} {
  const open: QueueTask[] = [];
  const finished: QueueTask[] = [];
  for (const task of tasks) {
    if (isOpenTask(task)) open.push(task);
    else finished.push(task);
  }
  return { open, finished };
}

/**
 * 把动作带回的那条任务写回清单（规格 Q-59：入队成功把带回的那条直接画出来，不等下一次刷新）。
 * 已有的原位换掉，别的行一动不动。新来的接在排队那一段的末尾——页面不排次序，这只是它落地的位置，
 * 真实的次序由紧跟着的一次重取来定。
 */
export function upsertTask(tasks: readonly QueueTask[], task: QueueTask): QueueTask[] {
  if (tasks.some((row) => row.id === task.id))
    return tasks.map((row) => (row.id === task.id ? task : row));
  let at = tasks.length;
  for (let index = 0; index < tasks.length; index++) {
    const row = tasks[index];
    if (row !== undefined && row.status !== "queued") {
      at = index;
      break;
    }
  }
  return [...tasks.slice(0, at), task, ...tasks.slice(at)];
}

/** 一行里的几个时间：入队必有；置顶、派发、收场有才列。 */
export interface TaskMoment {
  label: string;
  at: string;
}

export function taskMoments(
  task: Pick<QueueTask, "createdAt" | "pinnedAt" | "dispatchedAt" | "finishedAt">,
): TaskMoment[] {
  const moments: TaskMoment[] = [{ label: "入队", at: task.createdAt }];
  if (task.pinnedAt !== null) moments.push({ label: "置顶", at: task.pinnedAt });
  if (task.dispatchedAt !== null) moments.push({ label: "派发", at: task.dispatchedAt });
  if (task.finishedAt !== null) moments.push({ label: "收场", at: task.finishedAt });
  return moments;
}

/** 说明太长就折叠（设计 05「页面」：长的折叠，点开看全文）：过了两行，或者一行长过一屏。 */
export function taskTextIsLong(text: string): boolean {
  return [...text].length > 120 || text.split("\n").length > 2;
}

/** 等人的任务分支上有提交才给「合入」（规格 Q-57）：沙盒清单里 ahead 大于 0。算不出来（null）不给。 */
export function offersMerge(ahead: number | null | undefined): boolean {
  return typeof ahead === "number" && ahead > 0;
}

export type TaskAction = "pin" | "cancel" | "resume" | "merge" | "retry";

/**
 * 一个状态下给哪些操作（设计 05「人工操作」的状态表）：排队——置顶、取消；在跑——取消；
 * 等人——继续，分支上有提交再给合入，取消；失败和已取消——重试；完成——没有。
 * 哪一下要点两下由行自己按动作定（规格 Q-58），这里只列有哪些。
 */
export function taskActions(
  task: Pick<QueueTask, "status">,
  ahead: number | null | undefined,
): TaskAction[] {
  switch (task.status) {
    case "queued":
      return ["pin", "cancel"];
    case "running":
      return ["cancel"];
    case "waiting": {
      const actions: TaskAction[] = ["resume"];
      if (offersMerge(ahead)) actions.push("merge");
      actions.push("cancel");
      return actions;
    }
    case "failed":
    case "canceled":
      return ["retry"];
    case "done":
      return [];
  }
}

/** 沙盒清单里找任务用的那个沙盒（页面自己按 sandboxId 挑，设计 05「页面」）。 */
export function sandboxOf(
  sandboxId: string,
  sandboxes: readonly Sandbox[] | undefined,
): Sandbox | undefined {
  if (sandboxId === "" || sandboxes === undefined) return undefined;
  return sandboxes.find((box) => box.id === sandboxId);
}

/**
 * 等人的任务要人裁决的事（规格 Q-57）：页面不解析 reason（文案不固定），带沙盒的等人任务
 * 取这个沙盒最新的一份 blocked 回执，有就列；没有就不列。
 */
export function blockedReceiptOf(
  sandboxId: string,
  receipts: readonly Receipt[] | undefined,
): Receipt | undefined {
  if (sandboxId === "" || receipts === undefined) return undefined;
  let latest: Receipt | undefined;
  for (const receipt of receipts) {
    if (receipt.sandboxId !== sandboxId || receipt.status !== "blocked") continue;
    if (latest === undefined || receipt.seq > latest.seq) latest = receipt;
  }
  return latest;
}

/** 命中的类型和次数给人看的一行：「github-token × 1、jwt × 2」。 */
export function inspectionHitsLine(hits: readonly InspectionHit[]): string {
  return hits.map((hit) => `${hit.type} × ${String(hit.count)}`).join("、");
}

/** 回执清单的一页：全平台的清单，按工程过滤；after 是游标（升序，每次至多 200 条）。 */
export function fetchReceiptPage(projectId: string, after?: number): Promise<Outcome<ReceiptPage>> {
  return callApi(() =>
    api.GET("/api/v1/receipts", {
      params: { query: { projectId, ...(after === undefined ? {} : { after }) } },
    }),
  );
}

/**
 * 一个工程的全部回执：按游标往后翻到 hasMore 为假（设计 05「页面」），页面自己按 sandboxId 挑。
 * 任何一页失败就停在那页，把失败原样交回，不冒充「没有」。
 * 「取一页」是参数（缺省是真的调用）：单元测试交一份假的，不碰网络。
 */
export async function fetchProjectReceipts(
  projectId: string,
  page: (after: number | undefined) => Promise<Outcome<ReceiptPage>> = (after) =>
    fetchReceiptPage(projectId, after),
): Promise<Outcome<Receipt[]>> {
  const all: Receipt[] = [];
  let after: number | undefined;
  for (;;) {
    const outcome = await page(after);
    if (!outcome.ok) return outcome;
    const { receipts, hasMore, nextAfter } = outcome.data;
    // 说还有下一页、游标却不往前走（服务器不该这样）：这页不收、就此停住，
    // 别让一次坏响应把同一页并进去两遍，或者把页面转成死循环（2026-11-29 单元测试实弹）。
    if (hasMore && receipts.length > 0 && nextAfter <= (after ?? 0)) break;
    all.push(...receipts);
    if (!hasMore || receipts.length === 0) break;
    after = nextAfter;
  }
  return { ok: true, data: all };
}

/** 队列页的门：进得去、看不见、取失败、还在取。页面只管照着画。 */
export type QueueGate =
  | { kind: "missing" }
  | { kind: "failed"; explanation: Explanation }
  | { kind: "pending" }
  | { kind: "ready"; project: ProjectDetail };

/**
 * 这个地址能不能进（看不见和不存在回同一个 404，规格 Q-05；页面是同一张卡，同工程详情的口径）。
 * 不是编号的形状就不必等接口：地址栏里手滑的地址，按不存在处理。
 */
export function queueGate(
  projectId: string,
  detail: Outcome<{ project: ProjectDetail }> | undefined,
): QueueGate {
  if (!isProjectId(projectId)) return { kind: "missing" };
  if (detail === undefined) return { kind: "pending" };
  if (detail.ok) return { kind: "ready", project: detail.data.project };
  if (detail.failure.code === "not_found") return { kind: "missing" };
  return { kind: "failed", explanation: explainFailure(detail.failure, detail.details) };
}
