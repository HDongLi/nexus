import { ruleInspection } from "./inspection.ts";

/**
 * 助手配置的规则（设计 04b「规则」，2026-12-02 T-0067；2026-12-10 T-0113 扩 openhands 与 skills/mcpServers）：
 * 纯函数，路由声明、用例、种子三方共用，不抄第二遍。只依赖纯计算：不碰数据库、不起进程。
 *
 * 控制字符指 U+0000 到 U+001F 和 U+007F：每个字符串字段都不许含（命令的参数要经 cmd.exe 走，换行会截断——设计 04b 实测记录 L）。
 */

/** 任务名的规则（规格 A-11）：聊天位、沙盒、助手短名、技能名、MCP 服务名共用这一名字空间。 */
export const TASK_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const TASK_NAME_RULE = "名字是 1 到 40 个字母、数字、短横线或下划线";

/** 控制字符：U+0000 到 U+001F 和 U+007F（设计 04b「规则」）。 */
// eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符（设计 04b「规则」）
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 一段文本的码点数（长度都按码点数，一个四字节字符算一个，规格「术语」）。 */
export function codepoints(text: string): number {
  return [...text].length;
}

/** 适配器的三种（设计 04b + 2026-12-10 T-0113 设计 1A §2.1）。 */
export const ASSISTANT_ADAPTERS = ["ndjson", "claude-code", "openhands"] as const;
export type AssistantAdapter = (typeof ASSISTANT_ADAPTERS)[number];

/** 用力程度的五档（设计 04b）。 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** 环境变量的名字：^[A-Z_][A-Z0-9_]*$，不以 NEXUS_ 开头（平台给的三样不许盖）。 */
export const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const ENV_NAME_RESERVED_PREFIX = "NEXUS_";

export const ASSISTANT_NAME_MAX_CODEPOINTS = 64;
export const ASSISTANT_COMMAND_MAX_ARGS = 64;
export const ASSISTANT_COMMAND_ARG_MAX_CHARS = 4096;
export const ASSISTANT_ENV_MAX_ENTRIES = 64;
export const ASSISTANT_ENV_NAMES_MAX = 32;
export const ASSISTANT_MODEL_MAX_CHARS = 120;
export const ASSISTANT_SKILLS_MAX = 32;
export const ASSISTANT_MCP_SERVERS_MAX = 16;
export const MCP_CMD_ARG_MAX_CHARS = 1024;
export const MCP_ARGS_MAX = 32;

/** 固定值的环境变量里出现凭据样式的值回 400 时说的话（设计 04b 待裁点 1）。 */
export const SECRET_IN_ENV_MESSAGE =
  "这里不存密钥：把它放进运行平台那个账号的环境变量，名字填到『按名字透传』";

/** OpenHands 禁传非空 command 时说的话（2026-12-10 T-0113 设计 1A §2.1）。 */
export const OPENHANDS_COMMAND_MESSAGE = "OpenHands 走平台常驻服务地址，命令必须留空";

export interface McpStdioServer {
  readonly name: string;
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly envNames?: readonly string[] | undefined;
}

export interface McpHttpServer {
  readonly name: string;
  readonly transport: "http" | "sse";
  readonly url: string;
  readonly authEnvName?: string | undefined;
}

export type McpServerConfig = McpStdioServer | McpHttpServer;

/** 请求体能带的键（新建与改共用一个形状；新建时都可省，改时至少带一个）。 */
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
  skills?: readonly string[] | undefined;
  mcpServers?: readonly McpServerConfig[] | undefined;
}

/** 规范形式：每一样都有值（省略的落缺省），用例按它写库、比较「真变了」。 */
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
  skills: readonly string[];
  mcpServers: readonly McpServerConfig[];
}

export type Invalid = { kind: "invalid"; field: string; reason: string };
export type RuleResult = { kind: "ok"; value: AssistantFields } | Invalid;

const isInvalid = (value: unknown): value is Invalid =>
  typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "invalid";

export function assistantIdAccepted(id: string): boolean {
  return TASK_NAME_PATTERN.test(id);
}

export function envNameAccepted(name: string): boolean {
  return ENV_NAME_PATTERN.test(name) && !name.startsWith(ENV_NAME_RESERVED_PREFIX);
}

/** 一个固定值过安检规则层（九类凭据模式，规格 A-30）：命中回命中的类型，没有回 undefined。 */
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

function commandOf(
  adapter: AssistantAdapter,
  command: readonly string[] | undefined,
): readonly string[] | Invalid {
  if (adapter === "openhands") {
    if (command !== undefined && command.length > 0)
      return invalid("command", OPENHANDS_COMMAND_MESSAGE);
    return [];
  }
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

function envOf(
  env: Readonly<Record<string, string>> | undefined,
  field = "env",
): Readonly<Record<string, string>> | Invalid {
  if (env === undefined) return {};
  const entries = Object.entries(env);
  if (entries.length > ASSISTANT_ENV_MAX_ENTRIES)
    return invalid(field, `固定值的环境变量至多 ${String(ASSISTANT_ENV_MAX_ENTRIES)} 项`);
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!envNameAccepted(key))
      return invalid(field, "环境变量的名字要像大写标识符，且不以 NEXUS_ 开头");
    if (credentialHit(value) !== undefined) return invalid(field, SECRET_IN_ENV_MESSAGE);
    if (CONTROL_CHARS.test(value)) return invalid(field, "环境变量的值不许含控制字符");
    out[key] = value;
  }
  return out;
}

function envNamesOf(
  names: readonly string[] | undefined,
  field = "envNames",
): readonly string[] | Invalid {
  if (names === undefined) return [];
  if (names.length > ASSISTANT_ENV_NAMES_MAX)
    return invalid(field, `按名字透传至多 ${String(ASSISTANT_ENV_NAMES_MAX)} 个名字`);
  const seen = new Set<string>();
  for (const name of names) {
    if (!envNameAccepted(name)) return invalid(field, "名字要像大写标识符，且不以 NEXUS_ 开头");
    if (seen.has(name)) return invalid(field, "名字不许重复");
    seen.add(name);
  }
  return [...names].sort();
}

function skillsOf(
  adapter: AssistantAdapter,
  skills: readonly string[] | undefined,
): readonly string[] | Invalid {
  if (skills === undefined || skills.length === 0) return [];
  if (adapter !== "openhands") return invalid("skills", "只有 OpenHands 助手支持声明 skills");
  if (skills.length > ASSISTANT_SKILLS_MAX)
    return invalid("skills", `技能白名单至多 ${String(ASSISTANT_SKILLS_MAX)} 项`);
  const seen = new Set<string>();
  for (const item of skills) {
    if (!TASK_NAME_PATTERN.test(item)) return invalid("skills", TASK_NAME_RULE);
    if (seen.has(item)) return invalid("skills", "技能名不许重复");
    seen.add(item);
  }
  return [...skills];
}

function mcpServersOf(
  adapter: AssistantAdapter,
  servers: readonly McpServerConfig[] | undefined,
): readonly McpServerConfig[] | Invalid {
  if (servers === undefined || servers.length === 0) return [];
  if (adapter !== "openhands")
    return invalid("mcpServers", "只有 OpenHands 助手支持声明 mcpServers");
  if (servers.length > ASSISTANT_MCP_SERVERS_MAX)
    return invalid("mcpServers", `MCP 服务至多 ${String(ASSISTANT_MCP_SERVERS_MAX)} 项`);
  const seen = new Set<string>();
  const out: McpServerConfig[] = [];
  for (const server of servers) {
    if (!TASK_NAME_PATTERN.test(server.name)) return invalid("mcpServers", TASK_NAME_RULE);
    if (seen.has(server.name)) return invalid("mcpServers", "MCP 服务名不许重复");
    seen.add(server.name);
    if (server.transport === "stdio") {
      if (
        server.command.length < 1 ||
        server.command.length > MCP_CMD_ARG_MAX_CHARS ||
        CONTROL_CHARS.test(server.command)
      )
        return invalid("mcpServers", "MCP 命令是 1 到 1024 个字符且不含控制字符");
      const args = server.args;
      if (args !== undefined) {
        if (args.length > MCP_ARGS_MAX) return invalid("mcpServers", "MCP 参数至多 32 项");
        for (const arg of args) {
          if (arg.length < 1 || arg.length > MCP_CMD_ARG_MAX_CHARS || CONTROL_CHARS.test(arg))
            return invalid("mcpServers", "MCP 参数是 1 到 1024 个字符且不含控制字符");
        }
      }
      const env = envOf(server.env, "mcpServers");
      if (isInvalid(env)) return env;
      const envNames = envNamesOf(server.envNames, "mcpServers");
      if (isInvalid(envNames)) return envNames;
      out.push({
        name: server.name,
        transport: "stdio",
        command: server.command,
        ...(args === undefined ? {} : { args: [...args] }),
        ...(server.env === undefined ? {} : { env }),
        ...(server.envNames === undefined ? {} : { envNames }),
      });
    } else if (server.transport === "http" || server.transport === "sse") {
      if (CONTROL_CHARS.test(server.url)) return invalid("mcpServers", "MCP 地址不含控制字符");
      let parsed: URL;
      try {
        parsed = new URL(server.url);
      } catch {
        return invalid("mcpServers", "MCP 地址不是合法 URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        return invalid("mcpServers", "MCP 地址协议只能是 http 或 https");
      if (parsed.username !== "" || parsed.password !== "")
        return invalid("mcpServers", "MCP 地址不能带账号和口令");
      if (credentialHit(server.url) !== undefined)
        return invalid("mcpServers", SECRET_IN_ENV_MESSAGE);
      if (server.authEnvName !== undefined && !envNameAccepted(server.authEnvName))
        return invalid("mcpServers", "认证环境变量名要像大写标识符，且不以 NEXUS_ 开头");
      out.push({
        name: server.name,
        transport: server.transport,
        url: server.url,
        ...(server.authEnvName === undefined ? {} : { authEnvName: server.authEnvName }),
      });
    } else {
      return invalid("mcpServers", "MCP transport 只能是 stdio、http 或 sse");
    }
  }
  return out;
}

/** 一份输入按规则收下，回规范形式；不合格回是哪个字段、为什么。 */
export function checkAssistant(input: AssistantInput): RuleResult {
  if (input.id !== undefined && !assistantIdAccepted(input.id))
    return invalid("id", "编号是 1 到 40 个字母、数字、短横线或下划线");
  const name = nameOf(input.name);
  if (isInvalid(name)) return name;
  const adapter = input.adapter ?? "ndjson";
  if (!(ASSISTANT_ADAPTERS as readonly string[]).includes(adapter))
    return invalid("adapter", "适配器只有 ndjson、claude-code、openhands 三种");
  const command = commandOf(adapter, input.command);
  if (isInvalid(command)) return command;
  const env = envOf(input.env);
  if (isInvalid(env)) return env;
  const envNames = envNamesOf(input.envNames);
  if (isInvalid(envNames)) return envNames;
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
  const resume = input.resume ?? true;
  if (adapter === "claude-code") {
    if (command.length !== 1)
      return invalid("command", "Claude Code 的命令只有可执行文件一项，旗标平台自己拼");
    if (input.resume === false)
      return invalid("resume", "Claude Code 一定支持续接，不能明写 false");
  }
  if (adapter === "openhands" && input.resume === false)
    return invalid("resume", "OpenHands 一定支持续接，不能明写 false");
  const skills = skillsOf(adapter, input.skills);
  if (isInvalid(skills)) return skills;
  const mcpServers = mcpServersOf(adapter, input.mcpServers);
  if (isInvalid(mcpServers)) return mcpServers;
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
      skills,
      mcpServers,
    },
  };
}
