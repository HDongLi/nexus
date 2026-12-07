import type { AppChanges, ConfigChanges, OverallHealthStatus, ProviderChanges } from "./events.ts";
import type { ProviderProbeShape, RouteParamsShape } from "./schemas.ts";
import {
  API_KEY_ENV_VAR_RE,
  APP_SLUG_LOWER_RE,
  SLUG_LOWER_RE,
  baseUrlProblem,
  codepoints,
  hasControlChars,
  isValidModelInput,
  isValidUtcDay,
  normalizeBaseUrl,
  truncateCodepoints,
} from "./url.ts";

/**
 * AI 网关纯规则函数（GW-07..GW-24、GW-37、GW-43、GW-49，2026-12-06）。
 * 全文件零副作用、零 I/O，便于高密度表驱动单元测试。
 */

export interface ConfigValues {
  enabled: boolean;
  defaultProviderId: string | null;
  defaultCapability: string;
  strictModels: boolean;
}

/** 网关总配置代码内唯一缺省值（GW-07）。 */
export const DEFAULT_CONFIG: Readonly<ConfigValues> = {
  enabled: false,
  defaultProviderId: null,
  defaultCapability: "text",
  strictModels: false,
};

/** 环境变量只读查询器（GW-11）。 */
export type EnvLookup = (name: string) => string | undefined;

export function lexCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 归一化供应商短名或能力名（小写后校验）。不合规回 undefined。 */
export function normalizeSlug(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  return SLUG_LOWER_RE.test(lower) ? lower : undefined;
}

/** 归一化应用短名（小写后校验）。不合规回 undefined。 */
export function normalizeAppSlug(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  return APP_SLUG_LOWER_RE.test(lower) ? lower : undefined;
}

/** 归一化能力名（GW-18：小写归一化后校验）。 */
export const normalizeCapability = normalizeSlug;

/** 归一化模型清单：去首尾空白、去重、按码点字典序排序（GW-10）。 */
export function normalizeModels(models: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of models) {
    const trimmed = raw.trim();
    if (trimmed !== "") unique.add(trimmed);
  }
  return [...unique].sort(lexCompare);
}

/** 清洗路由缺省参数，仅保留显式给定的三个合法键。 */
export function cleanRouteParams(params: RouteParamsShape | undefined): RouteParamsShape {
  const out: RouteParamsShape = {};
  if (params?.temperature !== undefined) out.temperature = params.temperature;
  if (params?.top_p !== undefined) out.top_p = params.top_p;
  if (params?.max_tokens !== undefined) out.max_tokens = params.max_tokens;
  return out;
}

export function routeParamsEqual(a: RouteParamsShape, b: RouteParamsShape): boolean {
  return a.temperature === b.temperature && a.top_p === b.top_p && a.max_tokens === b.max_tokens;
}

/**
 * 从环境变量查询上游凭据（GW-11 防御性白名单：只允许 AI_GATEWAY_KEY_*）。
 * 返回非空白原文，否则返回 undefined。
 */
export function lookupCredential(envVar: string, env: EnvLookup): string | undefined {
  if (envVar === "" || !API_KEY_ENV_VAR_RE.test(envVar)) return undefined;
  const val = env(envVar);
  return val !== undefined && val.trim() !== "" ? val : undefined;
}

/** 供应商凭据是否已在当前进程环境中就绪（GW-11：空串返回 false，非空且环境非空白返回 true）。 */
export function isCredentialSet(envVar: string, env: EnvLookup): boolean {
  return lookupCredential(envVar, env) !== undefined;
}

/**
 * 解析多形态上游模型清单（GW-16）：
 * ① OpenAI 标准 `{ data: [{ id }] }`
 * ② Ollama 原生 `{ models: [{ name | model }] }`
 * ③ 裸数组 `[{ id }]`
 * 不符合任一形态返回 undefined；符合但为空列表返回 `[]`。
 */
export function parseUpstreamModels(json: unknown): string[] | undefined {
  const extractFromList = (list: unknown[], mode: "id" | "ollama"): string[] | undefined => {
    const collected: string[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
      const rec = item as Record<string, unknown>;
      const raw = mode === "id" ? rec.id : typeof rec.name === "string" ? rec.name : rec.model;
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (trimmed !== "" && !hasControlChars(trimmed) && !/\s/.test(trimmed)) {
        collected.push(trimmed);
      }
    }
    return normalizeModels(collected);
  };

  if (Array.isArray(json)) {
    return extractFromList(json, "id");
  }
  if (typeof json !== "object" || json === null) return undefined;
  const obj = json as Record<string, unknown>;
  if (Array.isArray(obj.data)) return extractFromList(obj.data, "id");
  if (Array.isArray(obj.models)) return extractFromList(obj.models, "ollama");
  return undefined;
}

/** 配置差异计算（GW-08）：无真变更回 undefined。 */
export function configChangesOf(
  before: ConfigValues,
  after: ConfigValues,
): ConfigChanges | undefined {
  const changes: ConfigChanges = {};
  if (before.enabled !== after.enabled)
    changes.enabled = { from: before.enabled, to: after.enabled };
  if (before.defaultProviderId !== after.defaultProviderId) {
    changes.defaultProviderId = { from: before.defaultProviderId, to: after.defaultProviderId };
  }
  if (before.defaultCapability !== after.defaultCapability) {
    changes.defaultCapability = { from: before.defaultCapability, to: after.defaultCapability };
  }
  if (before.strictModels !== after.strictModels) {
    changes.strictModels = { from: before.strictModels, to: after.strictModels };
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

export interface ProviderMutableFields {
  name: string;
  baseUrl: string;
  apiKeyEnvVar: string;
  supportsStreamUsage: boolean;
  models: string[];
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** 供应商差异计算（GW-13）：无真变更回 undefined。 */
export function providerChangesOf(
  before: ProviderMutableFields,
  after: ProviderMutableFields,
): ProviderChanges | undefined {
  const changes: ProviderChanges = {};
  if (before.name !== after.name) changes.name = { from: before.name, to: after.name };
  if (before.baseUrl !== after.baseUrl)
    changes.baseUrl = { from: before.baseUrl, to: after.baseUrl };
  if (before.apiKeyEnvVar !== after.apiKeyEnvVar) {
    changes.apiKeyEnvVar = { from: before.apiKeyEnvVar, to: after.apiKeyEnvVar };
  }
  if (before.supportsStreamUsage !== after.supportsStreamUsage) {
    changes.supportsStreamUsage = {
      from: before.supportsStreamUsage,
      to: after.supportsStreamUsage,
    };
  }
  if (!stringArraysEqual(before.models, after.models)) {
    changes.models = { from: before.models, to: after.models };
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

/** 应用元数据差异计算（GW-28）：无真变更回 undefined。 */
export function appChangesOf(
  before: { displayName: string; quotaDaily: number | null },
  after: { displayName: string; quotaDaily: number | null },
): AppChanges | undefined {
  const changes: AppChanges = {};
  if (before.displayName !== after.displayName) {
    changes.displayName = { from: before.displayName, to: after.displayName };
  }
  if (before.quotaDaily !== after.quotaDaily) {
    changes.quotaDaily = { from: before.quotaDaily, to: after.quotaDaily };
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

export interface RouteEntryLike {
  capability: string;
  model: string;
  providerId: string | null;
  params: RouteParamsShape;
}

export type RelayRouteResolution =
  | {
      ok: true;
      mode: "routed" | "passthrough";
      capability: string;
      model: string;
      providerId: string | null;
      params: RouteParamsShape;
      note: string;
    }
  | {
      ok: false;
      allowed: string[];
    };

/** 按路由表与严格模式解析中继目标（GW-24）。 */
export function resolveRelayRoute(
  requestedModel: string | undefined,
  routes: readonly RouteEntryLike[],
  config: Pick<ConfigValues, "defaultProviderId" | "defaultCapability" | "strictModels">,
): RelayRouteResolution {
  const raw = typeof requestedModel === "string" ? requestedModel.trim() : "";
  if (routes.length === 0) {
    return {
      ok: true,
      mode: "passthrough",
      capability: "",
      model: raw,
      providerId: config.defaultProviderId,
      params: {},
      note: "",
    };
  }
  const byCap = new Map(routes.map((r) => [r.capability, r]));
  const hit = byCap.get(raw.toLowerCase());
  if (hit !== undefined) {
    return {
      ok: true,
      mode: "routed",
      capability: hit.capability,
      model: hit.model,
      providerId: hit.providerId ?? config.defaultProviderId,
      params: hit.params,
      note: "",
    };
  }
  if (config.strictModels) {
    return { ok: false, allowed: routes.map((r) => r.capability).sort(lexCompare) };
  }
  const fallback = byCap.get(config.defaultCapability) ?? routes[0]!;
  return {
    ok: true,
    mode: "routed",
    capability: fallback.capability,
    model: fallback.model,
    providerId: fallback.providerId ?? config.defaultProviderId,
    params: fallback.params,
    note: truncateCodepoints(`coerced:${raw}->${fallback.capability}`, 120),
  };
}

/** 改写中继请求体：改写 model、补缺默认参数不覆盖、按需注入 stream_options.include_usage（GW-23、GW-35、GW-37）。 */
export function rewriteRelayBody(
  body: Record<string, unknown>,
  options: {
    path: string;
    mode: "routed" | "passthrough";
    model: string;
    defaultParams: RouteParamsShape;
    supportsStreamUsage: boolean;
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  if (options.mode === "routed") {
    out.model = options.model;
  }
  const paramKeys = ["temperature", "top_p", "max_tokens"] as const;
  for (const key of paramKeys) {
    if (options.defaultParams[key] !== undefined && out[key] === undefined) {
      out[key] = options.defaultParams[key];
    }
  }
  const needsStreamOptions =
    (options.path === "/chat/completions" || options.path === "/completions") &&
    out.stream === true &&
    options.supportsStreamUsage;
  if (needsStreamOptions) {
    const existing = out.stream_options;
    if (existing === undefined) {
      out.stream_options = { include_usage: true };
    } else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
      out.stream_options = { ...(existing as Record<string, unknown>), include_usage: true };
    }
  }
  return out;
}

/** 汇总整体健康度（GW-43）。 */
export function computeHealthOverall(
  enabled: boolean,
  probes: readonly Pick<ProviderProbeShape, "status">[],
): { overall: OverallHealthStatus; okProviders: number } {
  if (!enabled) return { overall: "disabled", okProviders: 0 };
  if (probes.length === 0) return { overall: "unconfigured", okProviders: 0 };
  if (probes.every((p) => p.status === "unknown")) return { overall: "unknown", okProviders: 0 };
  const okProviders = probes.filter((p) => p.status === "up").length;
  if (okProviders === probes.length) return { overall: "healthy", okProviders };
  if (okProviders > 0) return { overall: "degraded", okProviders };
  return { overall: "down", okProviders: 0 };
}

/** 拼接账本 note 并截断至 120 码点。 */
export function combineNotes(first: string, second: string): string {
  if (first === "") return truncateCodepoints(second, 120);
  if (second === "") return truncateCodepoints(first, 120);
  return truncateCodepoints(`${first};${second}`, 120);
}

/** 取某时刻的 UTC 日期字符串 YYYY-MM-DD（GW-30、GW-49）。 */
export function utcDayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** UTC 日期加减天数。 */
export function addUtcDays(day: string, deltaDays: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return utcDayOf(dt);
}

/** 两个 UTC 日期相差的天数（to - from）。 */
export function diffUtcDays(from: string, to: string): number {
  const [y1, m1, d1] = from.split("-").map(Number) as [number, number, number];
  const [y2, m2, d2] = to.split("-").map(Number) as [number, number, number];
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

export {
  baseUrlProblem,
  codepoints,
  isValidModelInput,
  isValidUtcDay,
  normalizeBaseUrl,
  truncateCodepoints,
};
