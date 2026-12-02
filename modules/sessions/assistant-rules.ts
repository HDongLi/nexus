import { ruleInspection } from "./inspection.ts";
import { CONTROL_CHARS, TASK_NAME_PATTERN, codepoints } from "./schemas.ts";

/**
 * 助手配置的规则（设计 04b「规则」，2026-12-02 T-0067）：纯函数，路由声明、用例、种子三方共用，不抄第二遍。
 * 只依赖 zod 形状之外的纯计算：不碰数据库、不起进程。
 *
 * 控制字符指 U+0000 到 U+001F 和 U+007F：下面每个字符串字段都不许含（命令的参数要经 cmd.exe 走，
 * 换行会被截断——设计 04b 实测记录 L；平台自己生成的参数一律单行，管理员配的也必须单行）。
 */

/** 适配器的两种（设计 04b「适配器的接缝」；T-0068 接真助手时 adapters.ts 登记的就是这两种）。 */
export const ASSISTANT_ADAPTERS = ["ndjson", "claude-code"] as const;
export type AssistantAdapter = (typeof ASSISTANT_ADAPTERS)[number];

/** 用力程度的五档（本机 2.1.318 帮助的原文；版本变了这张表跟着改）。 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** 环境变量的名字：^[A-Z_][A-Z0-9_]*$。固定值和按名字透传共用。 */
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
/** 平台给代理的三样（NEXUS_SESSION_CREDENTIAL/ID/API_BASE）不许被盖。 */
const ENV_NAME_RESERVED_PREFIX = "NEXUS_";

export const ASSISTANT_NAME_MAX_CODEPOINTS = 64;
export const ASSISTANT_COMMAND_MAX_ARGS = 64;
export const ASSISTANT_COMMAND_ARG_MAX_CHARS = 4096;
export const ASSISTANT_ENV_MAX_ENTRIES = 64;
export const ASSISTANT_ENV_NAMES_MAX = 32;
export const ASSISTANT_MODEL_MAX_CHARS = 120;

/** 这里不存密钥：固定值的环境变量里出现凭据样式的值回 400 时说的话（设计 04b 待裁点 1 的「怎么钉」）。 */
export const SECRET_IN_ENV_MESSAGE =
  "这里不存密钥：把它放进运行平台那个账号的环境变量，名字填到『按名字透传』";

/** 请求体能带的键（新建与改共用一个形状；新建时都可省，改时至少带一个）。id 只在建与改里有意义。 */
export interface AssistantInput {
  id?: string | undefined;
  name?: string | undefined;
  adapter?: AssistantAdapter | undefined;
  command?: readonly string[] | undefined;
  env?: Readonly<Record<string, string>> | undefined;
  envNames?: readonly string[] | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  resume?: boolean | undefined;
  isDefault?: boolean | undefined;
}

/** 规范形式：每一样都有值（省略的落缺省），用例按它写库、比较「真变了」。id 不在这里（另判）。 */
export interface AssistantFields {
  name: string;
  adapter: AssistantAdapter;
  command: readonly string[];
  env: Readonly<Record<string, string>>;
  envNames: readonly string[];
  model: string;
  effort: string;
  resume: boolean;
  isDefault: boolean;
}

export type Invalid = { kind: "invalid"; field: string; reason: string };
export type RuleResult = { kind: "ok"; value: AssistantFields } | Invalid;

const isInvalid = (value: unknown): value is Invalid =>
  typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "invalid";

/** 编号：同任务名的式子（^[A-Za-z0-9_-]{1,40}$）。 */
export function assistantIdAccepted(id: string): boolean {
  return TASK_NAME_PATTERN.test(id);
}

/**
 * 一个固定值的环境变量的值过安检规则层（九类凭据模式，规格 A-30 那套）：命中回命中的类型，没有回 undefined。
 * 只看值，不看名字：名字像 TOKEN 而值不像凭据的不算（防误杀同 A-30 的口径）。
 */
export function credentialHit(value: string): string | undefined {
  return ruleInspection(value, "in", "").hits[0]?.type;
}

const invalid = (field: string, reason: string): Invalid => ({ kind: "invalid", field, reason });

function nameOf(raw: string | undefined): string | Invalid {
  const name = raw?.trim() ?? "";
  const length = codepoints(name);
  if (length < 1 || length > ASSISTANT_NAME_MAX_CODEPOINTS)
    return invalid("name", `名字要在 1 到 ${String(ASSISTANT_NAME_MAX_CODEPOINTS)} 个码点之间`);
  if (CONTROL_CHARS.test(name)) return invalid("name", "名字不许含控制字符");
  return name;
}

function commandOf(command: readonly string[] | undefined): readonly string[] | Invalid {
  if (command === undefined) return invalid("command", "命令不能省");
  if (command.length < 1 || command.length > ASSISTANT_COMMAND_MAX_ARGS)
    return invalid("command", `命令要 1 到 ${String(ASSISTANT_COMMAND_MAX_ARGS)} 个参数`);
  for (const arg of command) {
    if (arg.length < 1 || arg.length > ASSISTANT_COMMAND_ARG_MAX_CHARS)
      return invalid("command", `每个参数 1 到 ${String(ASSISTANT_COMMAND_ARG_MAX_CHARS)} 个字符`);
    if (CONTROL_CHARS.test(arg)) return invalid("command", "命令的每个参数是单行、没有控制字符");
  }
  return [...command];
}

function envNameAccepted(name: string): boolean {
  return ENV_NAME_PATTERN.test(name) && !name.startsWith(ENV_NAME_RESERVED_PREFIX);
}

function envOf(
  env: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | Invalid {
  if (env === undefined) return {};
  const entries = Object.entries(env);
  if (entries.length > ASSISTANT_ENV_MAX_ENTRIES)
    return invalid("env", `固定值的环境变量至多 ${String(ASSISTANT_ENV_MAX_ENTRIES)} 项`);
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!envNameAccepted(key))
      return invalid("env", "环境变量的名字要像大写标识符，且不以 NEXUS_ 开头");
    // 平台不存任何密钥（设计 04b 待裁点 1）：凭据样式的值当场拒，话里说去哪儿。
    // 排在控制字符之前：私钥块本来就多行，先说「这里不存密钥」才是管理员要看的那句（2026-12-02 实现定下）。
    if (credentialHit(value) !== undefined) return invalid("env", SECRET_IN_ENV_MESSAGE);
    if (CONTROL_CHARS.test(value)) return invalid("env", "环境变量的值不许含控制字符");
    out[key] = value;
  }
  return out;
}

function envNamesOf(names: readonly string[] | undefined): readonly string[] | Invalid {
  if (names === undefined) return [];
  if (names.length > ASSISTANT_ENV_NAMES_MAX)
    return invalid("envNames", `按名字透传至多 ${String(ASSISTANT_ENV_NAMES_MAX)} 个名字`);
  const seen = new Set<string>();
  for (const name of names) {
    if (!envNameAccepted(name))
      return invalid("envNames", "名字要像大写标识符，且不以 NEXUS_ 开头");
    if (seen.has(name)) return invalid("envNames", "名字不许重复");
    seen.add(name);
  }
  // 排序存：次序不讲究，「真变了才写」的比较才稳。
  return [...names].sort();
}

/**
 * 一份输入按规则收下，回规范形式；不合格回是哪个字段、为什么。
 * 改的时候用例先把补丁并到现有字段上再调它，所以「这个适配器用不上的键带了就 400」在新建与改两条路上同一个判法。
 */
export function checkAssistant(input: AssistantInput): RuleResult {
  // 编号带了就判（新建可省、改不带）：种子那条路只过这一个函数，编号不合要在这里拦下（2026-12-02 集成测试实弹）。
  if (input.id !== undefined && !assistantIdAccepted(input.id))
    return invalid("id", "编号是 1 到 40 个字母、数字、短横线或下划线");
  const name = nameOf(input.name);
  if (isInvalid(name)) return name;
  // 省略按 ndjson：种子那一份（环境变量 ASSISTANTS）沿用旧形状，没有 adapter 这一项。
  const adapter = input.adapter ?? "ndjson";
  if (!ASSISTANT_ADAPTERS.includes(adapter))
    return invalid("adapter", "适配器只有 ndjson、claude-code 两种");
  const command = commandOf(input.command);
  if (isInvalid(command)) return command;
  const env = envOf(input.env);
  if (isInvalid(env)) return env;
  const envNames = envNamesOf(input.envNames);
  if (isInvalid(envNames)) return envNames;
  // 模型与用力程度：空串等于留空（用它的缺省）；只对 claude-code 有意义，通用线协议带了就是 400——
  // 明说比悄悄忽略好排障。清掉原来的值（换适配器之后）给空串，放行。
  const model = input.model ?? "";
  const effort = input.effort ?? "";
  if (adapter === "ndjson" && model !== "")
    return invalid("model", "通用线协议的助手用不上模型这一项");
  if (adapter === "ndjson" && effort !== "")
    return invalid("effort", "通用线协议的助手用不上用力程度这一项");
  if (
    model.length > ASSISTANT_MODEL_MAX_CHARS ||
    (model !== "" && /\s/.test(model)) ||
    CONTROL_CHARS.test(model)
  )
    return invalid("model", `模型是 1 到 ${String(ASSISTANT_MODEL_MAX_CHARS)} 个字符，不含空白`);
  if (effort !== "" && !(EFFORT_LEVELS as readonly string[]).includes(effort))
    return invalid("effort", "用力程度是 low、medium、high、xhigh、max 之一");
  // 续接：缺省真；claude-code 恒为真——明写 false 是 400（它的续接在拉起时决定，T-0068）。
  const resume = input.resume ?? true;
  if (adapter === "claude-code") {
    if (command.length !== 1)
      return invalid("command", "Claude Code 的命令只有可执行文件一项，旗标平台自己拼");
    if (input.resume === false)
      return invalid("resume", "Claude Code 一定支持续接，不能明写 false");
  }
  return {
    kind: "ok",
    value: {
      name,
      adapter,
      command,
      env,
      envNames,
      model,
      effort,
      resume,
      isDefault: input.isDefault ?? false,
    },
  };
}
