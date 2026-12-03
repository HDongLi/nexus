import { randomUUID } from "node:crypto";
import type {
  Adapter,
  AdapterKind,
  AgentEvent,
  AgentParser,
  ParserContext,
  PlatformCommand,
} from "./adapter.ts";

/**
 * Claude Code 的适配器（设计 04b「适配器：Claude Code」，2026-12-02 T-0068）。
 *
 * 一个常驻进程、流式输入输出：平台往标准输入写一行一条，它往标准输出写一行一条 JSON。
 * 事实的来路是设计 04b 文末的「实测记录」（2026-12-01，Claude Code 2.1.318）：这里的每一行翻译都对着那些行写，
 * 样本测试（adapter-claude.test.ts）的样本就是那些原文——假件要和真件同一个契约。
 *
 * 命令行由平台按会话种类拼，不进管理员的配置：旗标实现的是平台自己的规矩（A-15）——说会话只给只读三件工具，
 * 沙盒 bypassPermissions，两种都关掉它自己的设置来路和全部 MCP（服务器账号的、工程仓库里的设置、钩子一概不加载）。
 * 「绝不停下来等人」由三层保住：打印模式没有终端；没有审批方时自动拒绝；--permission-prompts none 把拒绝写成整段会话的规则。
 */

/** 平台铸的控制请求编号的前缀：握手、打断两种。解析器按前缀认——一个进程里只有平台在发控制请求。 */
const INIT_PREFIX = "nexus-init-";
const INTERRUPT_PREFIX = "nexus-interrupt-";

/** 说会话只给这三件只读工具（设计 04b 待裁点 5，实测记录 K）。 */
export const TALK_TOOLS = "Read,Glob,Grep";
/** 工具调用摘要至多这么多个码点（设计 04b「映射表」）。 */
export const SUMMARY_MAX_CODEPOINTS = 200;
/** 平台写的系统条目（代理报错、接口重试）里带进来的那一段至多这么多个码点。 */
const DETAIL_MAX_CODEPOINTS = 200;

/** 三种会话种类共用的旗标（实测记录 C、E、J、K）。 */
const BASE_FLAGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--permission-prompts",
  "none",
  "--setting-sources",
  "",
  "--strict-mcp-config",
] as const;

/** 续不上时的那句话（实测记录 G 的原文）。 */
const NO_CONVERSATION = "No conversation found with session ID";

/** 入参里是路径的工具（读写改）：摘要给工作目录下的相对路径，别的工具给入参的 JSON。 */
const PATH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);

export interface ClaudeCommandInput {
  executable: string;
  kind: AdapterKind;
  contextId: string | undefined;
  resume: string | undefined;
  model: string;
  effort: string;
}

/**
 * 按会话种类拼命令行（设计 04b「命令行」的表）：
 *   说会话   <exe> <共用旗标> --tools "Read,Glob,Grep" [--model M] [--effort E] (--session-id U | --resume U)
 *   沙盒     同上，去掉 --tools，换成 --permission-mode bypassPermissions
 *   试一下   同说会话，--tools ""，不带续接；可选项里只带模型
 * 首次启动 --session-id，有轨迹 --resume；模型和用力程度留空就不带。
 */
export function buildClaudeCommand(input: ClaudeCommandInput): string[] {
  const args: string[] = [input.executable, ...BASE_FLAGS];
  if (input.kind === "sandbox") args.push("--permission-mode", "bypassPermissions");
  else args.push("--tools", input.kind === "probe" ? "" : TALK_TOOLS);
  if (input.model !== "") args.push("--model", input.model);
  if (input.kind !== "probe" && input.effort !== "") args.push("--effort", input.effort);
  if (input.kind === "probe") return args;
  if (input.resume !== undefined) args.push("--resume", input.resume);
  else if (input.contextId !== undefined && input.contextId !== "")
    args.push("--session-id", input.contextId);
  return args;
}

function controlRequest(prefix: string, subtype: string): string {
  return JSON.stringify({
    type: "control_request",
    request_id: `${prefix}${randomUUID()}`,
    request: { subtype },
  });
}

/** 一段文字的首行、至多 limit 个码点（按码点数，四字节字符算一个）。 */
function firstLine(value: unknown, limit: number): string {
  const text = String(value ?? "").split("\n")[0] ?? "";
  return [...text].slice(0, limit).join("");
}

/** 工作目录下的路径写成相对的（设计 04b 待裁点 12：平台派生的摘要里不出现服务器路径）。 */
export function relativize(path: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === "" || path === "") return path;
  const fold = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  if (!fold(path).startsWith(fold(cwd))) return path;
  const rest = path.slice(cwd.length);
  return rest.replace(/^[\\/]+/, "");
}

/** 平台派生的一行摘要：读写改给相对路径，Bash 给命令的首行，别的给入参的 JSON；至多 200 个码点。 */
export function summarizeToolUse(
  block: { name?: unknown; input?: unknown },
  cwd: string | undefined,
): string {
  const name = typeof block.name === "string" ? block.name : "";
  const input =
    typeof block.input === "object" && block.input !== null
      ? (block.input as Record<string, unknown>)
      : {};
  let text: string;
  if (name === "Bash") text = firstLine(input.command, SUMMARY_MAX_CODEPOINTS);
  else if (PATH_TOOLS.has(name)) {
    const raw = input.file_path ?? input.notebook_path;
    text = relativize(typeof raw === "string" ? raw : "", cwd);
  } else {
    try {
      text = JSON.stringify(input);
    } catch {
      text = "";
    }
  }
  return [...text].slice(0, SUMMARY_MAX_CODEPOINTS).join("");
}

/** 工具结果的 content：字符串就原样，块数组就取其中 text 块拼起来（中间不添字符，A-34 的口径）。 */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text"
    )
      text += String((block as { text?: unknown }).text ?? "");
  }
  return text;
}

/** 本轮出错的原因：errors 的第一项，没有就 result 的首行；至多 200 个码点。 */
function errorDetail(row: Record<string, unknown>): string {
  const errors = row.errors;
  if (Array.isArray(errors) && errors.length > 0 && typeof errors[0] === "string")
    return firstLine(errors[0], DETAIL_MAX_CODEPOINTS);
  return firstLine(row.result, DETAIL_MAX_CODEPOINTS);
}

/** 认出「续接的编号找不到」那一行结果（实测记录 G）：标准输出只有这一行，没有 init。 */
export function isResumeFailure(row: Record<string, unknown>): boolean {
  if (row.is_error !== true) return false;
  const errors = row.errors;
  if (
    Array.isArray(errors) &&
    errors.some((item) => typeof item === "string" && item.includes(NO_CONVERSATION))
  )
    return true;
  return typeof row.result === "string" && row.result.includes(NO_CONVERSATION);
}

/** 一行输出是不是 JSON 对象；不是就回 undefined（代理会打印自己的日志）。 */
function objectOf(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 一个进程一个解析器（映射表逐行照设计 04b）：
 *   control_response（握手的成功回应）→ ready
 *   system/init → turn_start（每轮消息到达后都来一行；不等第一条消息时一行都没有，所以不能当就绪）
 *   assistant 的 text / thinking / tool_use 块 → text / thinking / tool_call（带一行摘要）
 *   user 的 tool_result 块 → tool_result；合成的 user 文本行一律不翻
 *   result → turn_end；出错另记 notice，被打断的不记；permission_denials 非空另记 notice；续不上是 resume_failed
 *   system/api_retry → notice；thinking_tokens、status、permission_denied、不认识的 → 忽略（不认识的进日志，同一种只记一次）
 * 保险：工作态为假时收到属于一轮的输出行，先翻一个 turn_start。
 */
export function createClaudeParser(context: ParserContext = {}): AgentParser {
  const cwd = context.cwd;
  const log = context.log;
  let inTurn = false;
  let initLogged = false;
  const unknownSeen = new Set<string>();
  const noteUnknown = (key: string, info: Record<string, unknown>): void => {
    if (unknownSeen.has(key)) return;
    unknownSeen.add(key);
    log?.(info, "Claude Code 交了一行平台不认识的输出");
  };
  const beginTurn = (): AgentEvent[] => {
    inTurn = true;
    return [{ type: "turn_start" }];
  };
  /** 属于一轮的输出行在工作态为假时先翻 turn_start。 */
  const guarded = (events: AgentEvent[]): AgentEvent[] =>
    inTurn ? events : [...beginTurn(), ...events];

  const controlResponse = (row: Record<string, unknown>): AgentEvent[] => {
    const response =
      typeof row.response === "object" && row.response !== null
        ? (row.response as Record<string, unknown>)
        : undefined;
    if (response === undefined) return [];
    const requestId = String(response.request_id ?? "");
    if (!requestId.startsWith(INIT_PREFIX)) return [];
    if (response.subtype === "success") return [{ type: "ready" }];
    noteUnknown(`control_response:${String(response.subtype)}`, { subtype: response.subtype });
    return [];
  };

  const systemLine = (row: Record<string, unknown>): AgentEvent[] => {
    switch (row.subtype) {
      case "init": {
        // init 里有账号、机器上的路径：只挑这几样进日志，整行不落库（设计 04b「映射表」）。同一个进程只记第一次。
        if (!initLogged) {
          initLogged = true;
          log?.(
            {
              sessionId: row.session_id,
              model: row.model,
              permissionMode: row.permissionMode,
              claudeCodeVersion: row.claude_code_version,
              tools: Array.isArray(row.tools) ? row.tools : undefined,
            },
            "Claude Code 开始处理",
          );
        }
        return beginTurn();
      }
      case "api_retry": {
        const error = row.error;
        const category =
          typeof error === "string"
            ? firstLine(error, 60)
            : typeof error === "object" && error !== null
              ? String(
                  (error as { type?: unknown; category?: unknown }).type ??
                    (error as { category?: unknown }).category ??
                    "原因不明",
                )
              : "原因不明";
        return [
          {
            type: "notice",
            text: `模型接口在重试（第 ${String(row.attempt ?? "?")} 次：${[...category].slice(0, 60).join("")}）`,
          },
        ];
      }
      case "permission_denied":
      case "thinking_tokens":
      case "status":
        return [];
      default:
        noteUnknown(`system:${String(row.subtype)}`, { subtype: row.subtype });
        return [];
    }
  };

  const assistantLine = (row: Record<string, unknown>): AgentEvent[] => {
    const message =
      typeof row.message === "object" && row.message !== null
        ? (row.message as Record<string, unknown>)
        : undefined;
    if (message === undefined || !Array.isArray(message.content)) return [];
    // 合成的 assistant 行（接口出错的那句：model 是 <synthetic>、is_api_error_message 为真）不是模型的话：
    // 同一句话随 result 进「代理报错」的系统条目，这里不翻（实测记录 H）。
    if (row.is_api_error_message === true || message.is_api_error_message === true) return [];
    const events: AgentEvent[] = [];
    for (const block of message.content) {
      if (typeof block !== "object" || block === null) continue;
      const item = block as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string")
        events.push({ type: "text", text: item.text });
      else if (item.type === "thinking" && typeof item.thinking === "string")
        events.push({ type: "thinking", text: item.thinking });
      else if (
        item.type === "tool_use" &&
        typeof item.id === "string" &&
        typeof item.name === "string"
      )
        events.push({
          type: "tool_call",
          tool: item.name,
          callId: item.id,
          text: summarizeToolUse({ name: item.name, input: item.input }, cwd),
        });
    }
    return events.length === 0 ? [] : guarded(events);
  };

  const userLine = (row: Record<string, unknown>): AgentEvent[] => {
    const message =
      typeof row.message === "object" && row.message !== null
        ? (row.message as Record<string, unknown>)
        : undefined;
    if (message === undefined || message.is_api_error_message === true) return [];
    if (!Array.isArray(message.content)) return [];
    const events: AgentEvent[] = [];
    for (const block of message.content) {
      if (typeof block !== "object" || block === null) continue;
      const item = block as Record<string, unknown>;
      if (item.type !== "tool_result" || typeof item.tool_use_id !== "string") continue;
      const text = toolResultText(item.content);
      events.push({ type: "tool_result", callId: item.tool_use_id, text });
    }
    return events.length === 0 ? [] : guarded(events);
  };

  const resultLine = (row: Record<string, unknown>): AgentEvent[] => {
    if (isResumeFailure(row)) return [{ type: "resume_failed" }];
    const events: AgentEvent[] = [];
    const denials = Array.isArray(row.permission_denials) ? row.permission_denials.length : 0;
    if (denials > 0)
      events.push({ type: "notice", text: `有 ${String(denials)} 个动作因权限被拒。` });
    if (row.is_error === true && row.terminal_reason !== "aborted_streaming")
      events.push({ type: "notice", text: `代理报错：${errorDetail(row)}`, error: true });
    inTurn = false;
    events.push({ type: "turn_end" });
    return events;
  };

  return (line) => {
    const row = objectOf(line);
    if (row === undefined) return [];
    switch (row.type) {
      case "control_response":
        return controlResponse(row);
      case "system":
        return systemLine(row);
      case "assistant":
        return assistantLine(row);
      case "user":
        return userLine(row);
      case "result":
        return resultLine(row);
      default:
        noteUnknown(`type:${String(row.type)}`, { type: row.type });
        return [];
    }
  };
}

/** 反方向：人的消息写成一行。附件在正文后面列路径和名字（它在流式输入里没有结构化字段可放，设计 04b「映射表」）。 */
function userMessageLine(command: Extract<PlatformCommand, { type: "message" }>): string {
  const attachments = command.attachments ?? [];
  const list =
    attachments.length === 0
      ? ""
      : `\n\n附件（按路径读）：\n${attachments.map((item) => `- ${item.name}：${item.path}`).join("\n")}`;
  return JSON.stringify({
    type: "user",
    message: { role: "user", content: `${command.text}${list}` },
  });
}

/** Claude Code 的适配器本体，登记在 adapters.ts。 */
export const claudeCodeAdapter: Adapter = {
  id: "claude-code",
  resumeAtLaunch: true,
  interruptBeforeStop: true,
  wantsStderr: true,
  prepare: ({ assistant, kind, contextId, resume }) => ({
    command: buildClaudeCommand({
      executable: assistant.command[0] ?? "",
      kind,
      contextId,
      resume,
      model: assistant.model,
      effort: assistant.effort,
    }),
  }),
  handshake: () => [controlRequest(INIT_PREFIX, "initialize")],
  formatCommand: (command) => (command.type === "message" ? userMessageLine(command) : undefined),
  interruptLine: () => controlRequest(INTERRUPT_PREFIX, "interrupt"),
  createParser: createClaudeParser,
};
