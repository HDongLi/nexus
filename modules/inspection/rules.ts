import {
  MESSAGE_REDACTED,
  payloadSchemas as sessionsPayloadSchemas,
  ruleInspection,
  type MessageRedactedPayload,
} from "@nexus/sessions";
import type { ZodType } from "zod";
import {
  MODEL_FLAGGED,
  MODEL_UNANSWERED,
  SELFTEST_RUN,
  type ConfigChanges,
  modelFlaggedPayload,
  modelUnansweredPayload,
  selftestRunPayload,
} from "./events.ts";
import type { ConfigPatch, InspectionRecordShape, SelftestSampleShape } from "./schemas.ts";
import { normalizeModelUrl } from "./url.ts";

/**
 * 安检的纯函数（设计 12「文件怎么分」的 rules.ts，2026-12-03 T-0095）：地址的校验与规范化、触发词表与判定、
 * 回应的解析与置信度校验、引擎名的读取、自检的两条样例与判定、最近记录的投影、配置的真变了、疑似提示那一句。
 * 不碰数据库、不发请求、不读时钟。只依赖会话出口上的规则层和事件的形状——本文件谁都可以来拿，不成环。
 * 地址的校验与规范化在 url.ts（叶子文件）：schemas.ts 为了请求体的校验也要它，放这里就和 schemas.ts 成环
 * （它借本文件的事件投影，本文件借它的类型）。这里只转手，公开的出口不变。
 */

export { URL_RULE, URL_TOO_LONG, codepoints, modelUrlProblem, normalizeModelUrl } from "./url.ts";

/** 取前 max 个码点。 */
export function cutCodepoints(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

/** 两个端点拼在基址后面（设计 12「问答协议」）。 */
export const modelsUrl = (base: string): string => `${base}/v1/models`;
export const chatCompletionsUrl = (base: string): string => `${base}/v1/chat/completions`;

/** 配置的五个叶子，摊平的一层（表里的五列、事件的 changes、缺省值都按它说）。 */
export interface ConfigValues {
  enabled: boolean;
  modelEnabled: boolean;
  url: string;
  timeoutMs: number;
  threshold: number;
}

/** 缺省值只在代码里一份（规格 IN-10 的五项：闸真、模型层假、地址空、超时 6000 旧值、阈值 0.85 旧值）。 */
export const DEFAULT_CONFIG: Readonly<ConfigValues> = {
  enabled: true,
  modelEnabled: false,
  url: "",
  timeoutMs: 6000,
  threshold: 0.85,
};

/**
 * 真变了的叶子（规格 IN-11）：只看请求带了的键；地址先换成规范形式再比。
 * 一个都没变回 undefined——调用方回 200、不写、不发。url 带了的先过校验（路由那一层已经拦了不合的），这里只规范化。
 */
export function changesOf(current: ConfigValues, patch: ConfigPatch): ConfigChanges | undefined {
  const changes: ConfigChanges = {};
  if (patch.enabled !== undefined && patch.enabled !== current.enabled) {
    changes.enabled = { from: current.enabled, to: patch.enabled };
  }
  const model = patch.model;
  if (model !== undefined) {
    if (model.enabled !== undefined && model.enabled !== current.modelEnabled) {
      changes.modelEnabled = { from: current.modelEnabled, to: model.enabled };
    }
    if (model.url !== undefined) {
      const to = model.url === "" ? "" : normalizeModelUrl(model.url);
      if (to !== current.url) changes.url = { from: current.url, to };
    }
    if (model.timeoutMs !== undefined && model.timeoutMs !== current.timeoutMs) {
      changes.timeoutMs = { from: current.timeoutMs, to: model.timeoutMs };
    }
    if (model.threshold !== undefined && model.threshold !== current.threshold) {
      changes.threshold = { from: current.threshold, to: model.threshold };
    }
  }
  return Object.keys(changes).length === 0 ? undefined : changes;
}

/** 把 changes 并到现状上（事务里写库之前算要写的那一行）。 */
export function applyChanges(current: ConfigValues, changes: ConfigChanges): ConfigValues {
  return {
    enabled: changes.enabled?.to ?? current.enabled,
    modelEnabled: changes.modelEnabled?.to ?? current.modelEnabled,
    url: changes.url?.to ?? current.url,
    timeoutMs: changes.timeoutMs?.to ?? current.timeoutMs,
    threshold: changes.threshold?.to ?? current.threshold,
  };
}

// ---- 触发词（规格 IN-23） ----

/**
 * 触发词表（不分大小写）：中文八个词、英文十三个词。规格给的是词意，这里照词意重列；
 * 英文比较前把 `_`、`-` 当空格（`API_KEY`、`private-key` 也算「api key」「private key」）。
 * 「把端口改成 9000」不带其中任何一个：不问。
 */
export const TRIGGER_WORDS: readonly string[] = [
  "密码",
  "口令",
  "密钥",
  "私钥",
  "令牌",
  "凭据",
  "凭证",
  "认证头",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "token",
  "api key",
  "apikey",
  "credential",
  "private key",
  "authorization",
  "bearer",
];

/** 文本里带了哪个触发词（表驱动；空文本不问）。 */
export function hasTrigger(text: string): boolean {
  if (text === "") return false;
  const haystack = text.toLowerCase().replace(/[_\-\s]+/g, " ");
  return TRIGGER_WORDS.some((word) => haystack.includes(word));
}

// ---- 回应的解析（规格 IN-24） ----

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 模型层答的那一句里取置信度：把 content 当 JSON 解析；解不出就取第一个 `{` 到最后一个 `}` 之间再解一次
 * （小模型爱包一层说明）；解出来是对象、`confidence` 是 0 到 1 的数（含两端）才算答了，别的字段一概不看。
 * 缺 confidence、是字符串、-1、1.2、content 不是字符串，都回 undefined（没答上，原因 bad-answer）。
 */
export function parseConfidence(content: unknown): number | undefined {
  if (typeof content !== "string") return undefined;
  const parsed = tryJson(content) ?? tryJson(sliceBraces(content));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const confidence = (parsed as Record<string, unknown>).confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return undefined;
  if (confidence < 0 || confidence > 1) return undefined;
  return confidence;
}

function sliceBraces(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : "";
}

/** 从问一次的回应体里取置信度：2xx 的 JSON 里 `choices[0].message.content` 是字符串才算。 */
export function confidenceFromReply(json: unknown): number | undefined {
  if (typeof json !== "object" || json === null) return undefined;
  const choices = (json as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (typeof first !== "object" || first === null) return undefined;
  const message = (first as Record<string, unknown>).message;
  if (typeof message !== "object" || message === null) return undefined;
  return parseConfidence((message as Record<string, unknown>).content);
}

/**
 * 探活回应里自报的引擎名和模型名（设计 12「问答协议」）：`data` 是数组才算；
 * `data[0].owned_by` 是字符串就当引擎名（取前 40 个码点），`data[0].id` 是字符串就记成自报的模型名。
 */
export function readModelsReply(json: unknown): { backend: string; model: string } | undefined {
  if (typeof json !== "object" || json === null) return undefined;
  const data = (json as Record<string, unknown>).data;
  if (!Array.isArray(data)) return undefined;
  const first = data[0];
  const row = typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};
  return {
    backend: typeof row.owned_by === "string" ? cutCodepoints(row.owned_by, 40) : "",
    model: typeof row.id === "string" ? row.id : "",
  };
}

// ---- 自检的两条样例（规格 IN-18） ----

export interface SelftestSample {
  readonly tag: "credential" | "discussion";
  readonly text: string;
}

/** 两条内置样例是模块里的常量，不从请求体读：一条带一枚编造的厂商凭据（必须命中并脱敏），一条是正常的配置讨论（必须原样）。 */
export const SELFTEST_SAMPLES: readonly SelftestSample[] = [
  {
    tag: "credential",
    text: "部署脚本里先写好这一枚：sk-ant-api03-abcdefGHIJKLMN1234567890，上线前记得换掉。",
  },
  { tag: "discussion", text: "这个 password 字段是不是格式错了？" },
];

/** 自检只认规则层本身：工程编号用不上，给一个全零的。 */
const NIL_PROJECT = "00000000-0000-4000-8000-000000000000";

/** 两条各过一遍规则层（不经闸、不调模型）；text 是处理后的文本，至多 maxText 个码点。恰好两项，次序同 SELFTEST_SAMPLES。 */
export function runSelftestSamples(maxText: number): [SelftestSampleShape, SelftestSampleShape] {
  const [credential, discussion] = SELFTEST_SAMPLES.map((sample) => {
    const result = ruleInspection(sample.text, "in", NIL_PROJECT);
    return {
      tag: sample.tag,
      changed: result.verdict === "redacted",
      hits: [...result.hits],
      text: cutCodepoints(result.text, maxText),
    };
  });
  if (credential === undefined || discussion === undefined) throw new Error("自检的样例恰好两条");
  return [credential, discussion];
}

/** 两条都对才算通过：第一条 changed 真且 hits 非空，第二条 changed 假且 hits 空。 */
export function selftestPassed(samples: readonly SelftestSampleShape[]): boolean {
  const [credential, discussion] = samples;
  return (
    credential !== undefined &&
    discussion !== undefined &&
    credential.changed &&
    credential.hits.length > 0 &&
    !discussion.changed &&
    discussion.hits.length === 0
  );
}

// ---- 最近记录的投影（规格 IN-17） ----

/** 一条事件（事件日志的公开读接口给的那几列）。 */
export interface RecentSource {
  readonly id: number;
  readonly type: string;
  readonly payload: unknown;
  readonly occurredAt: string;
}

/** 四种记录各对应一个事件类型；别的类型在这里不认。 */
export const RECENT_TYPES = [
  "sessions.message.redacted",
  "inspection.model.flagged",
  "inspection.model.unanswered",
  "inspection.selftest.run",
] as const;

/**
 * 事件投影成记录：四种各按它的形状过一遍，不合形状的（别的模块往后改了事件、还没对齐的）跳过不进；
 * 按编号新的在前，至多 max 条。编号是事件日志的全局次序，四种事件混在一起也排得出先后。
 */
export function toRecentRecords(
  events: readonly RecentSource[],
  max: number,
): InspectionRecordShape[] {
  const records: Array<{ id: number; record: InspectionRecordShape }> = [];
  for (const event of events) {
    const record = project(event);
    if (record !== undefined) records.push({ id: event.id, record });
  }
  records.sort((a, b) => b.id - a.id);
  return records.slice(0, max).map((entry) => entry.record);
}

function project(event: RecentSource): InspectionRecordShape | undefined {
  const at = event.occurredAt;
  if (event.type === MESSAGE_REDACTED) {
    // 会话模块登记的形状在这里是宽类型的，按它导出的载荷类型收窄一次（形状只有一份，不抄第二遍）。
    const schema = sessionsPayloadSchemas[MESSAGE_REDACTED] as
      | ZodType<MessageRedactedPayload>
      | undefined;
    const parsed = schema?.safeParse(event.payload);
    if (!parsed?.success) return undefined;
    const { sessionId, projectId, direction, hits } = parsed.data;
    return { at, kind: "redaction", detail: { sessionId, projectId, direction, hits: [...hits] } };
  }
  if (event.type === MODEL_FLAGGED) {
    const parsed = modelFlaggedPayload.safeParse(event.payload);
    if (!parsed.success) return undefined;
    const { sessionId, projectId, confidence } = parsed.data;
    return { at, kind: "flagged", detail: { sessionId, projectId, confidence } };
  }
  if (event.type === MODEL_UNANSWERED) {
    const parsed = modelUnansweredPayload.safeParse(event.payload);
    if (!parsed.success) return undefined;
    return { at, kind: "unanswered", detail: { reason: parsed.data.reason } };
  }
  if (event.type === SELFTEST_RUN) {
    const parsed = selftestRunPayload.safeParse(event.payload);
    if (!parsed.success) return undefined;
    return { at, kind: "selftest", detail: { passed: parsed.data.passed } };
  }
  return undefined;
}

// ---- 疑似提示那一句（规格 IN-25） ----

/**
 * 给那条会话追加的系统条目：只有类型、序号和置信度，没有正文。置信取整到百分之几（向下取整，不说满）。
 * 旧页面写的是「已放行——若非有意传输请撤回重写」；新版没有撤回已发消息的动作，话改成「请更换那枚凭据」。
 */
export function flaggedNotice(seq: number, confidence: number): string {
  const percent = Math.floor(confidence * 100);
  return `安检提示：第 ${String(seq)} 条消息疑似含真实凭据（置信 ${String(percent)}%），已按原文发给代理。如果不是有意传输，请更换那枚凭据。`;
}
