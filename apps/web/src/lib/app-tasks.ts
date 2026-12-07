import type { ApiFailure, paths } from "@nexus/api-client";
import {
  explainFailure,
  waitingTime,
  type Explanation,
  type FailureDetails,
  type FailureIssue,
} from "./failure.ts";
import type { FieldErrors } from "./field-errors.ts";

/**
 * 工程详情页「应用任务投递令牌」管理面板的纯函数与契约类型（规格 AT-18，设计 P4，2026-12-07 W3-P4-FE）。
 * 全部请求与响应形状取自生成的 @nexus/api-client 契约（铁律 2）；
 * `app_tasks_*` 错误码中文翻译收敛于此，在 `explainFailure` 之上补充映射，不改动 `lib/failure.ts`。
 */

type Res<
  P extends keyof paths,
  M extends keyof paths[P],
  S extends number = 200,
> = paths[P][M] extends { responses: Record<S, { content: { "application/json": infer T } }> }
  ? T
  : never;
type Req<P extends keyof paths, M extends keyof paths[P]> = paths[P][M] extends {
  requestBody: { content: { "application/json": infer T } };
}
  ? T
  : never;

export type AppTaskTokenList = Res<"/api/v1/app-tasks/tokens", "get">;
export type AppTaskToken = AppTaskTokenList["tokens"][number];
export type IssuedAppTaskToken = Res<"/api/v1/app-tasks/tokens", "post", 201>;
export type CreateAppTaskTokenBody = Req<"/api/v1/app-tasks/tokens", "post">;
export type UpdateAppTaskTokenBody = Req<"/api/v1/app-tasks/tokens/{tokenId}", "patch">;

export const TOKEN_NAME_MAX_CODEPOINTS = 64;
export const RATE_LIMIT_PER_MINUTE_MIN = 1;
export const RATE_LIMIT_PER_MINUTE_MAX = 1_000;
export const DAILY_LIMIT_MIN = 1;
export const DAILY_LIMIT_MAX = 10_000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10;
export const DEFAULT_DAILY_LIMIT = 100;

export const NEVER_USED_TEXT = "尚未使用";
export const SHOWN_ONCE_TEXT = "明文仅显示这一次，关闭或刷新后无法再次查看";

/** 按工程隔离的令牌清单查询键。明文 `secret` 永不进入此缓存（AT-04、AT-18）。 */
export function appTaskTokensKey(projectId: string): string[] {
  return ["app-tasks", "tokens", projectId];
}

/** 展示前缀附省略号掩码。 */
export function formatTokenPrefix(tokenPrefix: string): string {
  return `${tokenPrefix}…`;
}

/**
 * 限频与今日用量摘要（设计 P4「前端管理入口设计」）：
 * - 双有限额：「10 次/分 · 今日 3/100」
 * - 仅分钟限额：「10 次/分 · 今日 3/不限」
 * - 仅日限额：「不限/分 · 今日 3/100」
 * - 均不限：今日 0 次时为「不限」，有调用时为「不限 · 今日 3 次」
 */
export function formatTokenLimits(
  token: Pick<AppTaskToken, "rateLimitPerMinute" | "dailyLimit" | "usedToday">,
): string {
  const used = String(Math.max(0, Math.trunc(token.usedToday)));
  if (token.rateLimitPerMinute === null && token.dailyLimit === null) {
    return token.usedToday > 0 ? `不限 · 今日 ${used} 次` : "不限";
  }
  const perMinute =
    token.rateLimitPerMinute === null ? "不限/分" : `${String(token.rateLimitPerMinute)} 次/分`;
  const daily =
    token.dailyLimit === null ? `今日 ${used}/不限` : `今日 ${used}/${String(token.dailyLimit)}`;
  return `${perMinute} · ${daily}`;
}

/** 是否已触及当日新建上限（用于行内状态徽章）。 */
export function isDailyLimitReached(
  token: Pick<AppTaskToken, "dailyLimit" | "usedToday">,
): boolean {
  return token.dailyLimit !== null && token.usedToday >= token.dailyLimit;
}

/**
 * 在 `explainFailure` 之上补充 5 个 `app_tasks_*` 专属错误码中文映射，
 * 并保留服务端返回的 `requestId` 以便卡内 / 表单内 `Notice` 常显（AT-18）。
 */
export function explainAppTasksFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  const base = translateAppTasksCode(failure, details) ?? explainFailure(failure, details);
  const requestId =
    failure.status > 0 && failure.requestId !== "" && failure.requestId !== "unknown"
      ? failure.requestId
      : base.requestId;
  return requestId === undefined ? base : { ...base, requestId };
}

function translateAppTasksCode(
  failure: ApiFailure,
  details: FailureDetails,
): Explanation | undefined {
  switch (failure.code) {
    case "app_tasks_token_name_taken":
      return {
        title: "令牌名称已被占用",
        detail: "同一工程下已存在同名令牌（不区分大小写），请换一个名称再试。",
      };
    case "app_tasks_token_invalid":
      return {
        title: "应用投递令牌无效",
        detail: "Bearer 令牌缺失、格式不对，或已轮换、已吊销。",
      };
    case "app_tasks_payload_too_large":
      return {
        title: "请求体超过上限",
        detail: "单次投递内容超过大小限制，请精简后再试。",
      };
    case "app_tasks_text_blocked":
      return {
        title: "任务说明被安检拦下",
        detail: "内容中含有像凭据的片段，任务未入队。改写后再试。",
      };
    case "app_tasks_rate_limited": {
      const wait = waitingTime(details.retryAfterSeconds);
      return {
        title: "触发投递限频",
        detail: `请${wait === "稍后" ? "" : " "}${wait}再试，或调高该令牌的限频配置。`,
      };
    }
    default:
      return undefined;
  }
}

export type TokenFormField = "name" | "rateLimitPerMinute" | "dailyLimit";

export interface TokenFormDraft {
  name: string;
  rateLimitPerMinute: string;
  dailyLimit: string;
}

export interface ParsedTokenForm {
  name: string;
  rateLimitPerMinute: number | null;
  dailyLimit: number | null;
}

/** 打开表单时的初始值：新建预填服务端默认限频（10 / 100），编辑回填当前值（null 对应空串）。 */
export function tokenFormDraftOf(editing?: AppTaskToken): TokenFormDraft {
  if (editing === undefined) {
    return {
      name: "",
      rateLimitPerMinute: String(DEFAULT_RATE_LIMIT_PER_MINUTE),
      dailyLimit: String(DEFAULT_DAILY_LIMIT),
    };
  }
  return {
    name: editing.name,
    rateLimitPerMinute:
      editing.rateLimitPerMinute === null ? "" : String(editing.rateLimitPerMinute),
    dailyLimit: editing.dailyLimit === null ? "" : String(editing.dailyLimit),
  };
}

/** 检查是否含 ASCII 控制字符（0x00..0x1f 与 0x7f，同后端 schemas.ts）。 */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseOptionalIntLimit(
  raw: string,
  min: number,
  max: number,
  label: string,
): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { value: null };
  if (!/^\d+$/.test(trimmed)) {
    return {
      value: null,
      error: `${label}须为 ${String(min)} 到 ${String(max)} 的整数，或留空表示不限`,
    };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return {
      value: null,
      error: `${label}须为 ${String(min)} 到 ${String(max)} 的整数，或留空表示不限`,
    };
  }
  return { value: num };
}

/** 校验并解析签发 / 编辑表单草稿。 */
export function parseTokenFormDraft(draft: TokenFormDraft): {
  parsed?: ParsedTokenForm;
  errors: FieldErrors<TokenFormField>;
} {
  const errors: FieldErrors<TokenFormField> = {};
  if (hasControlChar(draft.name)) {
    errors.name = "令牌名称不能含控制字符或空字符";
  } else {
    const trimmed = draft.name.trim();
    const len = [...trimmed].length;
    if (len < 1) errors.name = "请输入令牌名称";
    else if (len > TOKEN_NAME_MAX_CODEPOINTS) {
      errors.name = `令牌名称不能超过 ${String(TOKEN_NAME_MAX_CODEPOINTS)} 个字符`;
    }
  }

  const perMinute = parseOptionalIntLimit(
    draft.rateLimitPerMinute,
    RATE_LIMIT_PER_MINUTE_MIN,
    RATE_LIMIT_PER_MINUTE_MAX,
    "每分钟限频",
  );
  if (perMinute.error !== undefined) errors.rateLimitPerMinute = perMinute.error;

  const daily = parseOptionalIntLimit(
    draft.dailyLimit,
    DAILY_LIMIT_MIN,
    DAILY_LIMIT_MAX,
    "每日限额",
  );
  if (daily.error !== undefined) errors.dailyLimit = daily.error;

  if (Object.keys(errors).length > 0) return { errors };
  return {
    parsed: {
      name: draft.name.trim(),
      rateLimitPerMinute: perMinute.value,
      dailyLimit: daily.value,
    },
    errors,
  };
}

/** 判断编辑态草稿是否相对原值有改动。 */
export function hasTokenFormChanges(current: AppTaskToken, draft: TokenFormDraft): boolean {
  const currentPerMinute =
    current.rateLimitPerMinute === null ? "" : String(current.rateLimitPerMinute);
  const currentDaily = current.dailyLimit === null ? "" : String(current.dailyLimit);
  return (
    draft.name.trim() !== current.name ||
    draft.rateLimitPerMinute.trim() !== currentPerMinute ||
    draft.dailyLimit.trim() !== currentDaily
  );
}

/** 构造编辑 PATCH 局部请求体；无实际变更时返回 undefined，避免发空 PATCH。 */
export function buildUpdateTokenPatch(
  current: AppTaskToken,
  parsed: ParsedTokenForm,
): UpdateAppTaskTokenBody | undefined {
  const patch: UpdateAppTaskTokenBody = {};
  if (parsed.name !== current.name) patch.name = parsed.name;
  if (parsed.rateLimitPerMinute !== current.rateLimitPerMinute) {
    patch.rateLimitPerMinute = parsed.rateLimitPerMinute;
  }
  if (parsed.dailyLimit !== current.dailyLimit) patch.dailyLimit = parsed.dailyLimit;
  return Object.keys(patch).length === 0 ? undefined : patch;
}

const TOKEN_FORM_PATHS: Readonly<Record<string, TokenFormField>> = {
  name: "name",
  rateLimitPerMinute: "rateLimitPerMinute",
  dailyLimit: "dailyLimit",
};

/** 将后端 400 `details.issues` 拆到表单字段，未识别项收入 rest。 */
export function mapTokenFormIssues(
  issues: readonly FailureIssue[] | undefined,
  fallback: string,
): { fields: FieldErrors<TokenFormField>; rest: string[] } {
  if (issues === undefined || issues.length === 0) return { fields: {}, rest: [fallback] };
  const fields: FieldErrors<TokenFormField> = {};
  const rest: string[] = [];
  for (const issue of issues) {
    const key = TOKEN_FORM_PATHS[issue.path];
    if (key === undefined) rest.push(issue.message);
    else if (fields[key] === undefined) fields[key] = issue.message;
  }
  return { fields, rest };
}

/** 接入示例：只使用当前浏览器源与占位符 `<你的令牌>`，不含任何服务器路径或 `.jsonl`（AT-04、AT-18）。 */
export interface AppTasksExample {
  url: string;
  endpointLine: string;
  authHeader: string;
  jsonBody: string;
  curlSnippet: string;
}

export function buildAppTasksExample(origin: string): AppTasksExample {
  const base = origin.replace(/\/+$/, "");
  const url = `${base}/api/v1/app-tasks`;
  const authHeader = "Authorization: Bearer <你的令牌>";
  const sample = {
    text: "请排查首页统计卡的空状态文案",
    priority: "low",
    dedupeKey: "app-event-001",
  };
  const jsonBody = JSON.stringify(sample, null, 2);
  const compactJson = JSON.stringify(sample);
  const curlSnippet = [
    `curl -X POST "${url}" \\`,
    `  -H "${authHeader}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${compactJson}'`,
  ].join("\n");
  return {
    url,
    endpointLine: `POST ${url}`,
    authHeader,
    jsonBody,
    curlSnippet,
  };
}

/** 签发后将新令牌接在清单首位（服务端按 createdAt 降序），同 id 去重。 */
export function prependToken(tokens: readonly AppTaskToken[], next: AppTaskToken): AppTaskToken[] {
  const rest = tokens.filter((item) => item.id !== next.id);
  return [next, ...rest];
}

/** 编辑或轮换后原地替换对应令牌元数据，保持列表顺序不跳动。 */
export function replaceToken(tokens: readonly AppTaskToken[], next: AppTaskToken): AppTaskToken[] {
  let replaced = false;
  const out = tokens.map((item) => {
    if (item.id !== next.id) return item;
    replaced = true;
    return next;
  });
  return replaced ? out : [next, ...out];
}

/** 吊销后从清单缓存中摘除指定令牌。 */
export function withoutToken(tokens: readonly AppTaskToken[], tokenId: string): AppTaskToken[] {
  return tokens.filter((item) => item.id !== tokenId);
}
