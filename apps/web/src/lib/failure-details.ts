import type { CallResult } from "@nexus/api-client";
import { orderBlockers, type DeleteBlocker } from "./delete-blocked.ts";

/**
 * 失败响应里 `error.details` 带的东西（从 failure.ts 拆出来，铁律 8：单文件不超过 400 行；2026-12-02 T-0069）。
 * 这里只管「从响应里把附加信息取出来、认形状」，怎么说成人话仍在 failure.ts。
 * failure.ts 把这里的出口原样再交出去一次，页面只认 failure.ts 这一个出口。
 */

/** 一处安检命中：类型和次数（规格 Q-09 的形状，同会话规格发消息那条）。 */
export interface InspectionHit {
  type: string;
  count: number;
}

/** 一条校验没过的项：400 invalid_request 时校验器在 details.issues 里给的——哪个字段、哪句话（2026-12-02 T-0069）。 */
export interface FailureIssue {
  path: string;
  message: string;
}

export interface FailureDetails {
  retryAfterSeconds?: number;
  /** 废弃被拦时的未合入提交数（A-58）。 */
  commits?: number;
  /** 废弃被拦时工作树里有没有未提交的改动。 */
  dirty?: boolean;
  /** 入队被拦（queue_text_blocked）时命中的类型和次数；服务器没给就不带。 */
  hits?: InspectionHit[];
  /** 删除被挡（projects_delete_blocked）时挡着的情形；服务器没给就不带。 */
  reasons?: DeleteBlocker[];
  /** 400 invalid_request 时用例点名的不合规则的字段（details.field）；服务器没给就不带。 */
  field?: string;
  /** 400 invalid_request 时校验器逐条给的话（details.issues）；服务器没给就不带。 */
  issues?: FailureIssue[];
}

/** 命中列表里只收形状对得上的（类型是字符串、次数是有限的数）。 */
function hitsOf(value: unknown): InspectionHit[] {
  if (!Array.isArray(value)) return [];
  const out: InspectionHit[] = [];
  for (const hit of value) {
    if (typeof hit !== "object" || hit === null) continue;
    const { type, count } = hit as { type?: unknown; count?: unknown };
    if (
      typeof type === "string" &&
      type !== "" &&
      typeof count === "number" &&
      Number.isFinite(count)
    )
      out.push({ type, count });
  }
  return out;
}

/** 逐条的校验话：路径和话都是非空的字符串才收。 */
function issuesOf(value: unknown): FailureIssue[] {
  if (!Array.isArray(value)) return [];
  const out: FailureIssue[] = [];
  for (const issue of value) {
    if (typeof issue !== "object" || issue === null) continue;
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof path === "string" && path !== "" && typeof message === "string" && message !== "")
      out.push({ path, message });
  }
  return out;
}

/** 从客户端返回的整个结果里取 details。响应不是约定的形状时给空的，不崩。 */
export function detailsOf(result: CallResult): FailureDetails {
  const error = (result.error as { error?: { details?: Record<string, unknown> } } | null)?.error
    ?.details;
  const seconds = error?.retryAfterSeconds;
  const commits = error?.commits;
  const dirty = error?.dirty;
  const field = error?.field;
  const out: FailureDetails = {};
  if (typeof seconds === "number" && Number.isFinite(seconds)) out.retryAfterSeconds = seconds;
  if (typeof commits === "number" && Number.isFinite(commits)) out.commits = commits;
  if (typeof dirty === "boolean") out.dirty = dirty;
  if (Array.isArray(error?.hits)) out.hits = hitsOf(error.hits);
  if (Array.isArray(error?.reasons)) out.reasons = orderBlockers(error.reasons);
  if (typeof field === "string" && field !== "") out.field = field;
  if (Array.isArray(error?.issues)) out.issues = issuesOf(error.issues);
  return out;
}
