import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { FailureIssue } from "./failure-details.ts";
import type { FieldErrors } from "./field-errors.ts";

/**
 * AI 网关管理页的纯函数与契约类型（设计 P5「管理界面设计」，规格 GW-51..GW-55，2026-12-07 W2-P5-FE）。
 * 全部请求与响应形状取自生成的 @nexus/api-client 契约（铁律 2）；不反向 import failure.ts，避免成环。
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

export type AiGatewayConfig = Res<"/api/v1/ai-gateway/config", "get">["config"];
export type UpdateAiGatewayConfigBody = Req<"/api/v1/ai-gateway/config", "patch">;
export type AiGatewayProvider = Res<"/api/v1/ai-gateway/providers", "get">["providers"][number];
export type CreateAiGatewayProviderBody = Req<"/api/v1/ai-gateway/providers", "post">;
export type UpdateAiGatewayProviderBody = Req<"/api/v1/ai-gateway/providers/{providerId}", "patch">;
export type DiscoverModelsBody = Req<"/api/v1/ai-gateway/providers/discover-models", "post">;
export type DiscoverModelsResult = Res<"/api/v1/ai-gateway/providers/discover-models", "post">;
export type AiGatewayRoutesResponse = Res<"/api/v1/ai-gateway/routes", "get">;
export type AiGatewayRoute = AiGatewayRoutesResponse["routes"][number];
export type UpsertAiGatewayRouteBody = Req<"/api/v1/ai-gateway/routes/{capability}", "put">;
export type ProbeRouteBody = Req<"/api/v1/ai-gateway/routes/probe", "post">;
export type ProbeRouteResult = Res<"/api/v1/ai-gateway/routes/probe", "post">;
export type AiGatewayApp = Res<"/api/v1/ai-gateway/apps", "get">["apps"][number];
export type CreateAiGatewayAppBody = Req<"/api/v1/ai-gateway/apps", "post">;
export type UpdateAiGatewayAppBody = Req<"/api/v1/ai-gateway/apps/{appId}", "patch">;
export type AiGatewayHealth = Res<"/api/v1/ai-gateway/health", "get">["health"];
export type AiGatewayProviderProbe = AiGatewayHealth["probes"][number];
export type AiGatewayUsageSummary = Res<"/api/v1/ai-gateway/usage", "get">;
export type AiGatewayUsageRecordsPage = Res<"/api/v1/ai-gateway/usage/records", "get">;
export type AiGatewayUsageRecord = AiGatewayUsageRecordsPage["records"][number];

/** 侧栏健康徽章轮询间隔：60 秒（规格 GW-52）。 */
export const AI_GATEWAY_POLL_MS = 60_000;
export const AI_GATEWAY_TABS = ["providers", "routes", "apps"] as const;
export type AiGatewayTab = (typeof AI_GATEWAY_TABS)[number];
export const SUGGESTED_CAPABILITIES = ["text", "vision", "ocr", "embedding"] as const;
export const USAGE_DAY_OPTIONS = [7, 14, 30] as const;
export type UsageDaysOption = (typeof USAGE_DAY_OPTIONS)[number];
export const CREDENTIAL_ENV_HINT =
  "上游密钥须放在运行平台进程的环境变量里，变量名以 AI_GATEWAY_KEY_ 开头，这里只填变量名（本机无鉴权服务可留空）。";
export const DISABLE_GATEWAY_CONSEQUENCE = "停用后所有应用调用 AI 网关将立即返回 503";
export const CAPABILITY_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const APP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 与 failure.ts 的 Explanation 同形；不反向 import failure.ts 以免依赖成环。 */
export interface AiGatewayExplanation {
  title: string;
  detail: string;
  requestId?: string;
}

// [标题, 缺省正文, 优先转述服务器 message?, 附带 requestId?]
type FailureTuple = readonly [string, string, boolean?, boolean?];
const FAILURE_RULES: Readonly<Record<string, FailureTuple>> = {
  ai_gateway_disabled: ["AI 网关已停用", "网关总开关未启用，应用调用会被拒绝。请先启用 AI 网关。"],
  ai_gateway_provider_unconfigured: [
    "上游供应商未就绪",
    "未解析到有效供应商，或目标供应商的凭据环境变量未设置。请检查配置与运行环境。",
    true,
  ],
  ai_gateway_provider_slug_taken: ["供应商短名已被占用", "换一个短名再试。短名不区分大小写。"],
  ai_gateway_provider_in_use: [
    "供应商正在使用中",
    "该供应商正被能力路由引用或设为默认供应商，请先解除引用或改换默认后再删除。",
    true,
  ],
  ai_gateway_provider_models_conflict: [
    "模型清单与现有路由冲突",
    "新模型清单未覆盖现有路由正在使用的模型，请先调整对应路由或补全模型清单。",
    true,
  ],
  ai_gateway_default_capability_in_use: [
    "默认能力暂不可删除",
    "路由表中仍有其他能力，请先将默认能力切换为其他能力后再删除。",
  ],
  ai_gateway_app_exists: [
    "应用令牌已存在",
    "该应用短名已签发过令牌。如需更换，请在列表中对该应用执行「轮换」。",
  ],
  ai_gateway_token_invalid: [
    "应用令牌无效",
    "应用 Bearer 令牌缺失、格式不正确，或已轮换、已吊销。",
  ],
  ai_gateway_unknown_capability: [
    "未登记的能力名",
    "严格模式下只能请求路由表中已登记的能力名。",
    true,
  ],
  ai_gateway_quota_exceeded: [
    "今日令牌配额已用尽",
    "该应用当日（UTC）令牌配额已达上限，请调高配额或次日再试。",
  ],
  ai_gateway_overloaded: ["AI 网关正忙", "当前并发调用与等待队列已满，请稍后再试。"],
  ai_gateway_payload_too_large: ["请求体超过上限", "单次中继请求内容超出大小限制，请精简后再试。"],
  ai_gateway_upstream_unreachable: [
    "无法连接上游供应商",
    "请检查上游接口地址与网络连通性；持续失败请带请求号排查日志。",
    false,
    true,
  ],
  ai_gateway_upstream_timeout: [
    "上游供应商响应超时",
    "上游未在限定时间内返回，请稍后重试或带请求号排查日志。",
    false,
    true,
  ],
};

/** 14 个 ai_gateway_* 错误码的中文翻译（规格错误码表，2026-12-07 W2-P5-FE）。 */
export function aiGatewayFailure(failure: ApiFailure): AiGatewayExplanation | undefined {
  const rule = FAILURE_RULES[failure.code];
  if (rule === undefined) return undefined;
  const [title, own, preferServer, withRequestId] = rule;
  const serverText = failure.message.trim();
  const detail = preferServer === true && serverText !== "" ? serverText : own;
  return withRequestId === true
    ? { title, detail, requestId: failure.requestId }
    : { title, detail };
}

export const parseAiGatewayTab = (raw: unknown): AiGatewayTab =>
  typeof raw === "string" && (AI_GATEWAY_TABS as readonly string[]).includes(raw)
    ? (raw as AiGatewayTab)
    : "providers";

/** 总体健康度映射：色、页头词、侧栏紧凑词与悬停说明（规格 GW-43、GW-52）。 */
export function overallHealthBadge(health: AiGatewayHealth): {
  tone: StatusTone;
  label: string;
  navLabel: string;
  title: string;
} {
  const ratio = `${String(health.okProviders)}/${String(health.totalProviders)}`;
  const table: Record<AiGatewayHealth["overall"], readonly [StatusTone, string, string, string]> = {
    healthy: ["ok", "健康", ratio, `已联通 ${ratio} 家上游`],
    degraded: ["warn", "部分异常", ratio, `已联通 ${ratio} 家上游`],
    down: ["fail", "异常", ratio, `已联通 ${ratio} 家上游`],
    disabled: ["neutral", "已停用", "停用", "AI 网关已停用"],
    unconfigured: ["neutral", "未配置", "未配", "尚未配置可用上游供应商"],
    unknown: ["neutral", "巡检中", "待探", "正在等待巡检结果"],
  };
  const [tone, label, navLabel, title] = table[health.overall];
  return { tone, label, navLabel, title };
}

export function providerProbeBadge(probe: Pick<AiGatewayProviderProbe, "status">): {
  tone: StatusTone;
  label: string;
} {
  if (probe.status === "up") return { tone: "ok", label: "在线" };
  if (probe.status === "down") return { tone: "fail", label: "异常" };
  if (probe.status === "unconfigured") return { tone: "warn", label: "未配凭据" };
  return { tone: "neutral", label: "待探" };
}

/** 供应商凭据三态徽章：已配 / 未配 / 无密钥（规格 GW-54）。 */
export const providerCredentialBadge = (
  provider: Pick<AiGatewayProvider, "apiKeyEnvVar" | "credentialSet">,
): { tone: StatusTone; label: string } =>
  provider.apiKeyEnvVar === ""
    ? { tone: "neutral", label: "无密钥" }
    : provider.credentialSet
      ? { tone: "ok", label: "已配" }
      : { tone: "warn", label: "未配" };

/** 应用接入指引地址：仅使用当前浏览器来源，绝不拼入服务器路径或硬编码地址（规格 GW-54）。 */
export function gatewayAccessUrls(origin: string): { relayUrl: string; capabilitiesUrl: string } {
  const base = origin.replace(/\/+$/, "");
  return {
    relayUrl: `${base}/api/v1/ai-gateway/relay`,
    capabilitiesUrl: `${base}/api/v1/ai-gateway/capabilities`,
  };
}

const lexCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 文本 ↔ 模型清单（换行、逗号或空白分隔，去重并按字典序排列）。 */
export function parseModelsText(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\r\n,\s]+/u)) if (part.trim() !== "") seen.add(part.trim());
  return [...seen].sort(lexCmp);
}
export const formatModelsText = (models: readonly string[]): string => models.join("\n");

export interface ProviderDraft {
  name: string;
  baseUrl: string;
  apiKeyEnvVar: string;
  supportsStreamUsage: boolean;
  modelsText: string;
}

export const providerDraftOf = (p: AiGatewayProvider): ProviderDraft => ({
  name: p.name,
  baseUrl: p.baseUrl,
  apiKeyEnvVar: p.apiKeyEnvVar,
  supportsStreamUsage: p.supportsStreamUsage,
  modelsText: formatModelsText(p.models),
});

export function providerPatchOf(
  current: AiGatewayProvider,
  draft: ProviderDraft,
): UpdateAiGatewayProviderBody | undefined {
  const patch: UpdateAiGatewayProviderBody = {};
  const models = parseModelsText(draft.modelsText);
  if (draft.name.trim() !== current.name) patch.name = draft.name.trim();
  if (draft.baseUrl.trim() !== current.baseUrl) patch.baseUrl = draft.baseUrl.trim();
  if (draft.apiKeyEnvVar.trim() !== current.apiKeyEnvVar)
    patch.apiKeyEnvVar = draft.apiKeyEnvVar.trim();
  if (draft.supportsStreamUsage !== current.supportsStreamUsage)
    patch.supportsStreamUsage = draft.supportsStreamUsage;
  if (models.length !== current.models.length || models.some((v, i) => v !== current.models[i]))
    patch.models = models;
  return Object.keys(patch).length === 0 ? undefined : patch;
}

/** 供应商禁止删除的常显原因；可删除时回 null（规格 GW-14、GW-53）。 */
export function providerDeleteBlockReason(
  provider: Pick<AiGatewayProvider, "isDefault" | "referencedCapabilities" | "referencedByCount">,
): string | null {
  const refs = provider.referencedCapabilities.join("、");
  if (provider.isDefault && provider.referencedByCount > 0)
    return `正设为默认供应商且被路由引用（${refs}），请先改换默认并解除引用`;
  if (provider.isDefault) return "正设为默认供应商，请先改换其他供应商为默认后再删除";
  if (provider.referencedByCount > 0) return `正被能力路由引用（${refs}），请先解除引用后再删除`;
  return null;
}

export interface RouteDraft {
  providerId: string;
  model: string;
  temperature: string;
  top_p: string;
  max_tokens: string;
  note: string;
}
export type RouteDraftField = "model" | "temperature" | "top_p" | "max_tokens" | "note";

export const routeDraftOf = (route: AiGatewayRoute | undefined): RouteDraft =>
  route === undefined
    ? { providerId: "", model: "", temperature: "", top_p: "", max_tokens: "", note: "" }
    : {
        providerId: route.providerId ?? "",
        model: route.model,
        temperature: route.params.temperature === undefined ? "" : String(route.params.temperature),
        top_p: route.params.top_p === undefined ? "" : String(route.params.top_p),
        max_tokens: route.params.max_tokens === undefined ? "" : String(route.params.max_tokens),
        note: route.note,
      };

export function effectiveProviderOf(
  providerId: string,
  providers: readonly AiGatewayProvider[],
  defaultProviderId: string | null,
): AiGatewayProvider | undefined {
  const targetId = providerId === "" ? defaultProviderId : providerId;
  return targetId === null || targetId === ""
    ? undefined
    : providers.find((item) => item.id === targetId);
}

/** 合并 4 个建议能力槽位、已保存路由与界面新增自定义能力。 */
export function mergeRouteSlots(
  routes: readonly AiGatewayRoute[],
  customCaps: readonly string[],
): string[] {
  const seen = new Set<string>(SUGGESTED_CAPABILITIES);
  const extras = [...routes.map((r) => r.capability), ...customCaps].filter((cap) => {
    if (seen.has(cap)) return false;
    seen.add(cap);
    return true;
  });
  return [...SUGGESTED_CAPABILITIES, ...extras.sort(lexCmp)];
}

const ROUTE_NUM_RULES = [
  ["temperature", 0, 2, false, "须为 0 到 2 之间的数"],
  ["top_p", 0, 1, false, "须为 0 到 1 之间的数"],
  ["max_tokens", 1, 1_000_000, true, "须为 1 到 1,000,000 的整数"],
] as const;

/** 解析路由草稿为接口请求体；数值格式不对时按字段标错。 */
export function parseRouteDraft(draft: RouteDraft): {
  body?: UpsertAiGatewayRouteBody;
  errors: FieldErrors<RouteDraftField>;
} {
  const errors: FieldErrors<RouteDraftField> = {};
  const model = draft.model.trim();
  if (model === "") errors.model = "请选择或填写模型名";
  const params: NonNullable<UpsertAiGatewayRouteBody["params"]> = {};
  for (const [field, min, max, intOnly, msg] of ROUTE_NUM_RULES) {
    const t = draft[field].trim();
    if (t === "") continue;
    const v = Number(t);
    if ((intOnly ? Number.isInteger(v) : Number.isFinite(v)) && v >= min && v <= max)
      params[field] = v;
    else errors[field] = msg;
  }
  const note = draft.note.trim();
  if ([...note].length > 120) errors.note = "备注至多 120 个字符";
  if (Object.keys(errors).length > 0) return { errors };
  return {
    body: { model, providerId: draft.providerId === "" ? null : draft.providerId, params, note },
    errors,
  };
}

/** 将后端 400 `details.issues` 按字段路径拆分到对应字段框，认不出的收入 rest。 */
export function mapFieldIssues<F extends string>(
  issues: readonly FailureIssue[] | undefined,
  pathMap: Readonly<Record<string, F>>,
  fallback: string,
): { fields: FieldErrors<F>; rest: string[] } {
  if (issues === undefined || issues.length === 0) return { fields: {}, rest: [fallback] };
  const fields: FieldErrors<F> = {};
  const rest: string[] = [];
  for (const issue of issues) {
    const key = pathMap[issue.path];
    if (key === undefined) rest.push(issue.message);
    else if (fields[key] === undefined) fields[key] = issue.message;
  }
  return { fields, rest };
}

export interface UsageMatrixRow {
  appSlug: string;
  cells: Record<string, { calls: number; errorCalls: number; totalTokens: number }>;
  totalCalls: number;
  totalErrorCalls: number;
  totalTokens: number;
}

/** 把按应用×日聚合数组构造为矩阵表数据结构（行按 appSlug 升序，列按 day 升序）。 */
export function buildUsageMatrix(summary: AiGatewayUsageSummary): {
  days: string[];
  rows: UsageMatrixRow[];
} {
  const daySet = new Set<string>();
  const rowMap = new Map<string, UsageMatrixRow>();
  for (const { appSlug, day, calls, errorCalls, totalTokens } of summary.byAppDay) {
    daySet.add(day);
    const row = rowMap.get(appSlug) ?? {
      appSlug,
      cells: {},
      totalCalls: 0,
      totalErrorCalls: 0,
      totalTokens: 0,
    };
    const prev = row.cells[day];
    row.cells[day] = {
      calls: (prev?.calls ?? 0) + calls,
      errorCalls: (prev?.errorCalls ?? 0) + errorCalls,
      totalTokens: (prev?.totalTokens ?? 0) + totalTokens,
    };
    row.totalCalls += calls;
    row.totalErrorCalls += errorCalls;
    row.totalTokens += totalTokens;
    rowMap.set(appSlug, row);
  }
  return {
    days: [...daySet].sort(lexCmp),
    rows: [...rowMap.values()].sort((a, b) => lexCmp(a.appSlug, b.appSlug)),
  };
}

export const formatTokenCount = (value: number): string =>
  String(Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0))).replace(
    /\B(?=(\d{3})+(?!\d))/g,
    ",",
  );
export const recordStatusTone = (status: number): StatusTone =>
  status >= 200 && status < 300 ? "ok" : status >= 500 || status === 499 ? "fail" : "warn";
export const usageSourceLabel = (source: AiGatewayUsageRecord["usageSource"]): string =>
  source === "upstream_body" ? "非流式" : source === "upstream_stream" ? "流式" : "上游未回报";
