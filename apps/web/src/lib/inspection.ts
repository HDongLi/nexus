import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { FieldErrors } from "./field-errors.ts";
import {
  explainFailure,
  type Explanation,
  type FailureDetails,
  type FailureIssue,
} from "./failure.ts";
import { displayNameOf, type Project } from "./projects.ts";
import { formatLocalTime } from "./time.ts";

/**
 * 设置页「安检」一栏的展示逻辑（设计 12「页面」，2026-12-03 T-0096）：形状全部来自生成的契约（铁律 2），
 * 这里不手写接口路径和类型。全是纯函数，不渲染页面就能测（照 assistants.ts 的做法）；发请求在组件里。
 *
 * 这一栏不下结论的两处（规格 IN-32、设计 12「实现后的勘误」）：
 * - 没配地址、没配凭据如实说「没配」，不说成「离线」；
 * - 事后问模型层的那条队列页面看不见，也不替它说话：闸或模型层关掉之后，排着的那几条由平台直接丢掉、不问不记，
 *   所以最近的记录里不会因此多出「没答上」——页面不显示「还有几条在问」这类它答不了的数。
 */

type StatusOk = NonNullable<
  paths["/api/v1/inspection/status"]["get"]["responses"][200]
>["content"]["application/json"];
type SelftestOk = NonNullable<
  paths["/api/v1/inspection/selftest"]["post"]["responses"][200]
>["content"]["application/json"];
type PatchBody = NonNullable<
  paths["/api/v1/inspection/config"]["patch"]["requestBody"]
>["content"]["application/json"];

/** 状态接口的成功回体 `{ status }`。 */
export type InspectionStatusBody = NonNullable<StatusOk>;
export type InspectionStatus = InspectionStatusBody["status"];
/** 配置的五个叶子：闸，加模型层的开关、地址、超时、阈值。 */
export type InspectionConfig = InspectionStatus["config"];
export type InspectionModelConfig = InspectionConfig["model"];
export type InspectionModelStatus = InspectionStatus["model"];
/** 最近的一条记录：四种，`detail` 的键随 `kind` 定。 */
export type InspectionRecord = InspectionStatus["recent"][number];
export type UnansweredReason = NonNullable<InspectionModelStatus["lastUnanswered"]>["reason"];
type SelftestRaw = NonNullable<SelftestOk>["selftest"];
/** 自检的一条样例：带假密钥的（credential）或正常讨论的（discussion）。 */
export type SelftestSample = SelftestRaw["samples"][number];
/**
 * 自检结果。样例按只读数组收：契约里是恰好两项的元组，客户端交回来的类型却是数组，
 * 页面不靠位次取，按 `tag` 认哪一条是哪一条。
 */
export type Selftest = Omit<SelftestRaw, "samples"> & { samples: readonly SelftestSample[] };
/** 改配置的请求体：严格对象，多一个键 400。 */
export type InspectionPatchBody = NonNullable<PatchBody>;
export type InspectionModelPatch = NonNullable<InspectionPatchBody["model"]>;

/** 状态的缓存键：进页面取一次，之后每 10 秒一次（规格 IN-34；探活 60 秒一轮、改了地址立刻探，页面跟着变的时延至多一个间隔）。 */
export const inspectionStatusKey: string[] = ["inspection", "status"];
export const INSPECTION_POLL_MS = 10_000;

/** 这一栏里会发请求的四个动作：闸、模型层开关、小表单的保存、自检。在途和失败都按它记。 */
export type InspectionAction = "gate" | "model" | "form" | "selftest";
/** 走改配置那一条路由的三个动作。 */
export type ConfigAction = Exclude<InspectionAction, "selftest">;

// ---- 徽章 ----

/** 徽章的色和词。词说清楚，圆点不是唯一的提示（ui-kit StatusBadge 的约定）。 */
export interface BadgeInfo {
  tone: StatusTone;
  label: string;
}

/** 闸：开着成功色，关着警示色。 */
export function gateBadge(enabled: boolean): BadgeInfo {
  return enabled ? { tone: "ok", label: "闸：开" } : { tone: "warn", label: "闸：关" };
}

/** 模型层的徽章加补充的一句。 */
export interface ModelInfo extends BadgeInfo {
  note: string;
}

/** 凭据放在哪：凭据那一行的句子，也是状态行「没配凭据」时补充那一句的前半。 */
export const CREDENTIAL_HINT = "密钥放在运行平台那个账号的环境变量里";

/**
 * 模型层此刻怎么说（设计 12「状态行」的六行表）：按次序判第一个成立的。
 * 第 2、3 行在离线之前：没配地址、没配凭据是「没配」，探活根本没跑，不能说成离线（规格 IN-32）。
 */
export function modelInfo(config: InspectionModelConfig, model: InspectionModelStatus): ModelInfo {
  const checked =
    model.aliveCheckedAt === "" ? "" : `上次探活 ${formatLocalTime(model.aliveCheckedAt)}`;
  if (!config.enabled)
    return { tone: "neutral", label: "没开", note: "模型层没开：规则层照常工作。" };
  if (config.url === "")
    return { tone: "warn", label: "没配地址", note: "填上模型层的地址才会探。" };
  if (!model.credentialSet)
    return { tone: "warn", label: "没配凭据", note: `${CREDENTIAL_HINT}，配好了才会探。` };
  if (model.alive === "up")
    return {
      tone: "ok",
      label: "在线",
      note: model.backend === "" ? checked : `${checked}，自报 ${model.backend}`,
    };
  if (model.alive === "down") return { tone: "fail", label: "离线", note: checked };
  return { tone: "neutral", label: "还没探", note: checked };
}

/** 凭据那一行只有一句和徽章；页面没有输入框（规格 IN-10、IN-32）。 */
export function credentialBadge(credentialSet: boolean): BadgeInfo {
  return credentialSet ? { tone: "ok", label: "已配" } : { tone: "warn", label: "没配" };
}

/** 疑似线：模型判的置信度到了它就记一笔疑似。数值照实说。 */
export function thresholdText(threshold: number): string {
  return `疑似线 ${String(threshold)}`;
}

// ---- 没答上 ----

/** 三种原因各一句人话。 */
export function unansweredReasonText(reason: UnansweredReason): string {
  switch (reason) {
    case "unreachable":
      return "连不上模型层";
    case "timeout":
      return "等模型层超时";
    case "bad-answer":
      return "模型层的回答不是合法的答案";
  }
}

/** 状态行里「最近一次没答上」那一句；没有就说没有。 */
export function lastUnansweredText(last: InspectionModelStatus["lastUnanswered"]): string {
  if (last === null) return "最近没有没答上的";
  return `最近一次没答上：${formatLocalTime(last.at)}（${unansweredReasonText(last.reason)}）`;
}

// ---- 最近的记录 ----

/** 一条记录的样子：徽章的色和词，加一行说什么。没有正文——记录里本来就不带。 */
export interface RecordInfo extends BadgeInfo {
  text: string;
}

const DIRECTION_TEXT = { in: "发给代理", out: "代理交回" } as const;

/** 「类型×次数」，逗号隔开。 */
function hitsText(hits: readonly { type: string; count: number }[]): string {
  return hits.map((hit) => `${hit.type}×${String(hit.count)}`).join("，");
}

/**
 * 四种记录各一个样子（规格 IN-17，设计 12「最近的记录」）。
 * 疑似的置信取整到百分之几、向下取整：和写进会话轨迹的系统条目用的是同一个算式（modules/inspection/rules.ts），
 * 同一件事在两处是同一个数。
 */
export function recordInfo(record: InspectionRecord): RecordInfo {
  switch (record.kind) {
    case "redaction": {
      const hits = hitsText(record.detail.hits);
      const direction = DIRECTION_TEXT[record.detail.direction];
      return {
        tone: "neutral",
        label: "命中",
        text: hits === "" ? direction : `${direction} · ${hits}`,
      };
    }
    case "flagged":
      return {
        tone: "warn",
        label: "疑似",
        text: `置信 ${String(Math.floor(record.detail.confidence * 100))}%`,
      };
    case "unanswered":
      return { tone: "fail", label: "没答上", text: unansweredReasonText(record.detail.reason) };
    case "selftest":
      return {
        tone: "neutral",
        label: "自检",
        text: record.detail.passed ? "自检通过" : "自检没通过",
      };
  }
}

/** 记录带的工程编号；自检和没答上两种不带工程。 */
export function recordProjectId(record: InspectionRecord): string | undefined {
  return record.kind === "redaction" || record.kind === "flagged"
    ? record.detail.projectId
    : undefined;
}

/**
 * 工程的名字：拿工程清单对（管理员看得到全部）。对不上、或者清单还没到，显示编号的前八位——
 * 不像发布历史那样说「已删除」：清单没到时那句话是错的，这里两种情形合成一种诚实的说法。
 */
export function projectLabel(projectId: string, projects: readonly Project[] | undefined): string {
  const project = projects?.find((item) => item.id === projectId);
  return project === undefined ? projectId.slice(0, 8) : displayNameOf(project);
}

// ---- 自检 ----

export const SELFTEST_PASSED_TITLE = "自检通过：假密钥已脱敏，正常讨论未误杀";
export const SELFTEST_FAILED_TITLE = "自检没通过";
export const GATE_CLOSED_LINE = "闸现在关着：自检验的是规则层本身，这个结果不受影响。";

/** 自检结果常显的样子：一句标题，下面零到三行。 */
export interface SelftestView {
  tone: "success" | "error";
  title: string;
  lines: string[];
}

/**
 * 自检结果怎么说（规格 IN-18、IN-19，设计 12「自检那一块」）。通过与否照服务器给的 `passed`；
 * 哪一条不对按两条样例各自的结果说（和服务器同一条判定），两条都不对就都说。闸关着时另起一句：验的是规则层本身。
 */
export function selftestView(result: Selftest): SelftestView {
  // 两条样例按 tag 认，缺了那一条也算那一条不对（和「没有通过」同一个结论，不多猜）。
  const credential = result.samples.find((sample) => sample.tag === "credential");
  const discussion = result.samples.find((sample) => sample.tag === "discussion");
  const gateLine = result.gateEnabled ? [] : [GATE_CLOSED_LINE];
  if (result.passed) return { tone: "success", title: SELFTEST_PASSED_TITLE, lines: gateLine };
  const problems: string[] = [];
  if (credential === undefined || !(credential.changed && credential.hits.length > 0))
    problems.push("带假密钥的那一条没有被脱敏");
  if (discussion === undefined || discussion.changed || discussion.hits.length > 0)
    problems.push("正常的配置讨论被误判了");
  if (problems.length === 0) problems.push("两条样例的结果不对");
  return { tone: "error", title: SELFTEST_FAILED_TITLE, lines: [...problems, ...gateLine] };
}

// ---- 配置那一块 ----

/** 关闸的后果：确认态里悬停可见、读屏软件会念；第一下之后栏内也常显这一句（规格 IN-33）。 */
export const CLOSE_GATE_TITLE = "关了之后，发给代理的消息不再脱敏";
/** 模型层开关下面的一句说明。 */
export const MODEL_SWITCH_HINT =
  "规则层没命中、文本又像在传凭据时，事后问一个模型；只能提示，不拦。";
/** 凭据那一行的句子。 */
export const CREDENTIAL_LINE = `${CREDENTIAL_HINT}，这里只显示配没配。`;

/** 小表单的原始内容：三个框都是字。地址空串是「没配」。 */
export interface InspectionForm {
  url: string;
  timeoutMs: string;
  threshold: string;
}

export type InspectionField = keyof InspectionForm;
export type InspectionFormErrors = FieldErrors<InspectionField>;

/** 从现状填表单。 */
export function inspectionFormOf(model: InspectionModelConfig): InspectionForm {
  return { url: model.url, timeoutMs: String(model.timeoutMs), threshold: String(model.threshold) };
}

const TIMEOUT_ERROR = "超时要填一个整数（毫秒）";
const THRESHOLD_ERROR = "阈值要填一个数";

/** 有没有要保存的：按写法比，写法变了才算；保存按钮据此亮不亮。 */
export function formDiffers(current: InspectionModelConfig, form: InspectionForm): boolean {
  const base = inspectionFormOf(current);
  return (
    form.url.trim() !== base.url ||
    form.timeoutMs.trim() !== base.timeoutMs ||
    form.threshold.trim() !== base.threshold
  );
}

/**
 * 只发和现状不同的键（规格 IN-11、IN-33）：没带上的键服务器保持原值。
 * 页面只拦「不是数」这一种明显的；范围（100 到 30000、大于 0 小于 1）照服务器判，它的 400 由 fieldIssuesOf 挨到字段旁。
 * 写法不同、数值一样（`6000.0`）不算改了，不发——省得把一个没变的键送去让服务器说「什么都没变」。
 * 一样填错了也不拖着别的：填对的那几样照样放进 patch，错的只回它那句。
 */
export function modelPatchOf(
  current: InspectionModelConfig,
  form: InspectionForm,
): { patch: InspectionModelPatch | undefined; errors: InspectionFormErrors } {
  const patch: InspectionModelPatch = {};
  const errors: InspectionFormErrors = {};
  const url = form.url.trim();
  if (url !== current.url) patch.url = url;
  const timeoutText = form.timeoutMs.trim();
  const timeout = Number(timeoutText);
  if (timeoutText !== String(current.timeoutMs)) {
    if (timeoutText === "" || !Number.isInteger(timeout)) errors.timeoutMs = TIMEOUT_ERROR;
    else if (timeout !== current.timeoutMs) patch.timeoutMs = timeout;
  }
  const thresholdText = form.threshold.trim();
  const threshold = Number(thresholdText);
  if (thresholdText !== String(current.threshold)) {
    if (thresholdText === "" || !Number.isFinite(threshold)) errors.threshold = THRESHOLD_ERROR;
    else if (threshold !== current.threshold) patch.threshold = threshold;
  }
  return { patch: Object.keys(patch).length === 0 ? undefined : patch, errors };
}

/** 400 的字段路径 → 小表单的框；句子是页面自己的三句（设计 12「失败常显」）。 */
export const FIELD_RULES: Record<InspectionField, string> = {
  url: "地址要是 http 或 https 开头的完整地址，不带账号口令、查询串和 #",
  timeoutMs: "超时要在 100 到 30000 毫秒之间",
  threshold: "阈值要大于 0、小于 1",
};

const FIELD_PATHS: Record<string, InspectionField> = {
  "model.url": "url",
  "model.timeoutMs": "timeoutMs",
  "model.threshold": "threshold",
};

/** 认得路径的那几句挨到字段旁；认不出的（多带的键记在根上、`model` 里一个键都没带）整句转述。 */
export function fieldIssuesOf(
  issues: readonly FailureIssue[] | undefined,
  fallback: string,
): { fields: InspectionFormErrors; rest: string[] } {
  if (issues === undefined || issues.length === 0) return { fields: {}, rest: [fallback] };
  const fields: InspectionFormErrors = {};
  const rest: string[] = [];
  for (const issue of issues) {
    const field = FIELD_PATHS[issue.path];
    if (field === undefined) rest.push(issue.message);
    else fields[field] = FIELD_RULES[field];
  }
  return { fields, rest };
}

/**
 * 框下面那几句红字是一张表：页面自己拦的和服务器 400 说的都记在这里（同建号对话框，审查 T-0104 D-03，2026-12-03——
 * 以前服务器说的那句另存一份、留到下一次保存才换，人改对了还见红）。同一个框两句都有时以新说的为准：
 * 页面拦下的不会发出去，发出去被服务器拒了的，说的都是这一次提交。
 */
export function withFieldNotes(
  errors: InspectionFormErrors,
  notes: InspectionFormErrors,
): InspectionFormErrors {
  return { ...errors, ...notes };
}

/**
 * 人改了哪个框，那个框下面那句就撤：那句话说的是改之前的内容（值一变就清那一条，同 withoutErrorIfFilled 的来由，
 * 审查 T-0104 D-03）。不看新值空不空——地址空着是「没配」，也算改对了；改回现状之后保存点不动，除了再保存没有别的路清它。
 */
export function withoutFieldError(
  errors: InspectionFormErrors,
  field: InspectionField,
): InspectionFormErrors {
  if (errors[field] === undefined) return errors;
  const next = { ...errors };
  delete next[field];
  return next;
}

/** 改配置失败之后的样子：块内一条提示，加上小表单字段旁的几句。 */
export interface ActionFailure {
  title: string;
  detail: string;
  /** 服务器出了问题、或不认识的失败才带（同 Explanation）。 */
  requestId?: string;
  fields: InspectionFormErrors;
}

/** 一次改配置失败怎么显示：400 按路径分开交，其余照 explainFailure 翻好的说。 */
export function configFailureView(failure: ApiFailure, details: FailureDetails): ActionFailure {
  const text: Explanation = explainFailure(failure, details);
  const requestId = text.requestId === undefined ? {} : { requestId: text.requestId };
  if (failure.code !== "invalid_request")
    return { title: text.title, detail: text.detail, ...requestId, fields: {} };
  const { fields, rest } = fieldIssuesOf(details.issues, failure.message);
  return { title: "提交的内容不合法", detail: rest.join("；"), ...requestId, fields };
}
