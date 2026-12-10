import { relativize, SUMMARY_MAX_CODEPOINTS } from "./adapter-claude.ts";
import type {
  Adapter,
  AgentEvent,
  AgentParser,
  ParserContext,
  PlatformCommand,
} from "./adapter.ts";
import { ruleInspection } from "./inspection.ts";
import { connectOpenhandsBridge } from "./openhands-bridge.ts";

/**
 * 常驻 OpenHands Agent Server 适配器（2026-12-10 T-0113 设计 1A §2）：
 * - 事件帧逐类映射对齐 §2.3（ConversationStateUpdateEvent、ActionEvent、ObservationEvent、
 *   MessageEvent、StreamingDeltaEvent、PauseEvent、AgentErrorEvent、Condensation）；
 * - ActionEvent 摘要与报错文本经 cwd / PROJECTS_ROOT / DATA_DIR 双重脱敏，单行 ≤ 200 码点；
 * - 沙盒会话注入与 modules/queue/prompts.ts 同源的 6 键回执协议系统提示（§2.4）。
 */

const SHELL_TOOLS = new Set(["terminal", "execute_bash", "bash", "Bash", "CmdRunAction"]);
const KNOWN_SILENT_KINDS = new Set([
  "Condensation",
  "CondensationEvent",
  "CondensationRequest",
  "SystemPromptEvent",
]);

/** 沙盒会话注入的 6 键回执协议提示（与 modules/queue/prompts.ts 同源，不含任何凭据值或宿主机路径，§2.4）。 */
export const OPENHANDS_SANDBOX_PROMPT =
  "你在任务沙盒里：当前目录是这次任务的工作树，改动提交到当前分支。不推送，不变基，不动默认分支。\n" +
  "做完、受阻、失败都要交回执：向环境变量 NEXUS_API_BASE 指向的地址 POST /api/v1/receipts，" +
  "请求头 Authorization: Bearer <环境变量 NEXUS_SESSION_CREDENTIAL 的值>，正文是严格 6 键以内 JSON：" +
  "{ status, report, asks?, emits?, text?, audience? }——status 为 done、blocked、failed 之一，" +
  "report 为 200 字以内的结论，asks 为受阻时要人裁决的事（每项 title、不少于两个选项的 options、key），" +
  "emits 为派生的事（每项 type、object、summary），text 可选全文，audience 可选 user 或 platform。" +
  "用你手里的工具直接发这个请求；回 201 才算交上，回了 4xx 就按返回里的原因修正重交；" +
  "严禁在回复正文回显凭据值。";

function clipSingleLine(value: string, limit = SUMMARY_MAX_CODEPOINTS): string {
  const first = (value.split(/\r?\n/)[0] ?? "").replace(/\r$/, "");
  return [...first].slice(0, limit).join("");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripTrailingSlashes(dir: string): string {
  return dir.replace(/[\\/]+$/, "");
}

/**
 * 脱敏平台路径与凭据（2026-12-10 T-0113 §2.3，A-06 / A-42）：
 * 1. DATA_DIR/attachments/<文件名> 统一替换成 <attachment>/<文件名>，其余 DATA_DIR 剥除；
 * 2. cwd 转相对路径，其余 PROJECTS_ROOT 剥除；
 * 3. 过 ruleInspection 出方向脱敏并裁成 ≤ 200 码点单行。
 */
export function sanitizeOpenhandsText(
  raw: string,
  context: Pick<ParserContext, "cwd" | "dataDir" | "projectsRoot">,
  limit = SUMMARY_MAX_CODEPOINTS,
): string {
  let out = raw;
  const dataDir = context.dataDir === undefined ? "" : stripTrailingSlashes(context.dataDir);
  if (dataDir !== "") {
    const attachRe = new RegExp(
      `${escapeRegExp(dataDir)}[\\\\/]attachments[\\\\/]([^\\s"'` + "`" + `,;:)\\]}]+)`,
      "g",
    );
    out = out.replace(attachRe, (_match, file: string) => `<attachment>/${file}`);
    out = out.split(`${dataDir}/`).join("").split(`${dataDir}\\`).join("").split(dataDir).join("");
  }
  const cwd = context.cwd === undefined ? "" : stripTrailingSlashes(context.cwd);
  if (cwd !== "") {
    if (out === cwd) out = ".";
    else {
      out = out.split(`${cwd}/`).join("").split(`${cwd}\\`).join("").split(cwd).join(".");
    }
  }
  const projectsRoot =
    context.projectsRoot === undefined ? "" : stripTrailingSlashes(context.projectsRoot);
  if (projectsRoot !== "") {
    out = out
      .split(`${projectsRoot}/`)
      .join("")
      .split(`${projectsRoot}\\`)
      .join("")
      .split(projectsRoot)
      .join("");
  }
  const inspected = ruleInspection(out, "out", "").text;
  return clipSingleLine(inspected, limit);
}

/** 平台派生的 ActionEvent 单行脱敏摘要（≤ 200 码点，§2.3）。 */
export function summarizeAction(
  toolName: string,
  action: unknown,
  context: Pick<ParserContext, "cwd" | "dataDir" | "projectsRoot"> = {},
): string {
  const obj =
    typeof action === "object" && action !== null ? (action as Record<string, unknown>) : undefined;
  if (obj === undefined) {
    return sanitizeOpenhandsText(typeof action === "string" ? action : "", context);
  }
  const pathVal = obj.path ?? obj.file_path ?? obj.notebook_path;
  if (SHELL_TOOLS.has(toolName) || (typeof obj.command === "string" && pathVal === undefined)) {
    return sanitizeOpenhandsText(String(obj.command ?? ""), context);
  }
  if (typeof pathVal === "string") {
    const rel = relativize(pathVal, context.cwd);
    return sanitizeOpenhandsText(rel, context);
  }
  try {
    return sanitizeOpenhandsText(JSON.stringify(obj), context);
  } catch {
    return "";
  }
}

function extractTextBlocks(content: unknown): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };
  let text = "";
  let thinking = "";
  for (const item of content) {
    if (typeof item === "string") {
      text += item;
      continue;
    }
    if (typeof item !== "object" || item === null) continue;
    const block = item as Record<string, unknown>;
    if (block.type === "thinking" && typeof block.thinking === "string") {
      thinking += block.thinking;
    } else if (typeof block.text === "string") {
      text += block.text;
    }
  }
  return { text, thinking };
}

function extractThought(row: Record<string, unknown>): string {
  if (typeof row.thought === "string") return row.thought;
  if (Array.isArray(row.thought)) return extractTextBlocks(row.thought).text;
  if (typeof row.reasoning_content === "string") return row.reasoning_content;
  return "";
}

function extractObservationText(row: Record<string, unknown>): string {
  if (typeof row.content === "string") return row.content;
  if (Array.isArray(row.content)) return extractTextBlocks(row.content).text;
  const obs = row.observation;
  if (typeof obs === "string") return obs;
  if (typeof obs === "object" && obs !== null) {
    const record = obs as Record<string, unknown>;
    if (typeof record.content === "string") return record.content;
    if (Array.isArray(record.content)) return extractTextBlocks(record.content).text;
    if (typeof record.output === "string") return record.output;
    try {
      return JSON.stringify(record);
    } catch {
      return "";
    }
  }
  return "";
}

function extractExecutionStatus(row: Record<string, unknown>): string | undefined {
  if (typeof row.execution_status === "string") return row.execution_status;
  if (typeof row.agent_status === "string") return row.agent_status;
  if (row.key === "execution_status" && typeof row.value === "string") return row.value;
  if (row.key === "agent_status" && typeof row.value === "string") return row.value;
  const nested =
    row.key === "full_state" && typeof row.value === "object" && row.value !== null
      ? (row.value as Record<string, unknown>)
      : typeof row.state === "object" && row.state !== null
        ? (row.state as Record<string, unknown>)
        : undefined;
  if (nested !== undefined) {
    if (typeof nested.execution_status === "string") return nested.execution_status;
    if (typeof nested.agent_status === "string") return nested.agent_status;
  }
  return undefined;
}

function extractErrorDetail(row: Record<string, unknown>): string {
  for (const candidate of [row.error, row.detail, row.message, row.reason]) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
  }
  return "执行异常";
}

/** 一个会话连接一个有状态解析器（§2.3 映射表）。 */
export function createOpenhandsParser(context: ParserContext = {}): AgentParser {
  let readyEmitted = false;
  let inTurn = false;
  const unknownSeen = new Set<string>();

  const noteUnknown = (kind: string): void => {
    if (unknownSeen.has(kind)) return;
    unknownSeen.add(kind);
    context.log?.({ kind }, "OpenHands 交了一行未登记的事件");
  };

  const guarded = (events: AgentEvent[]): AgentEvent[] => {
    if (inTurn) return events;
    inTurn = true;
    return [{ type: "turn_start" }, ...events];
  };

  return (line: string): AgentEvent[] => {
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) return [];
      row = parsed as Record<string, unknown>;
    } catch {
      return [];
    }
    const kind = typeof row.kind === "string" ? row.kind : "";
    if (kind === "") return [];

    if (kind === "NexusResumeFailed") return [{ type: "resume_failed" }];
    if (kind === "StreamingDeltaEvent" || KNOWN_SILENT_KINDS.has(kind)) return [];

    if (kind === "ConversationStateUpdateEvent") {
      const status = extractExecutionStatus(row);
      if (status === undefined) return [];
      const out: AgentEvent[] = [];
      if (!readyEmitted) {
        if (
          status === "idle" ||
          status === "running" ||
          status === "paused" ||
          status === "finished"
        ) {
          readyEmitted = true;
          out.push({ type: "ready" });
          if (status === "running") {
            inTurn = true;
            out.push({ type: "turn_start" });
          }
          return out;
        }
        if (status === "error" || status === "stuck") {
          readyEmitted = true;
          inTurn = false;
          const detail = sanitizeOpenhandsText(extractErrorDetail(row), context);
          return [
            { type: "ready" },
            { type: "notice", text: `代理报错：${detail || status}`, error: true },
            { type: "turn_end" },
          ];
        }
        return [];
      }
      if (status === "running") {
        if (inTurn) return [];
        inTurn = true;
        return [{ type: "turn_start" }];
      }
      if (status === "paused" || status === "idle" || status === "finished") {
        if (!inTurn) return [];
        inTurn = false;
        return [{ type: "turn_end" }];
      }
      if (status === "error" || status === "stuck") {
        inTurn = false;
        const detail = sanitizeOpenhandsText(extractErrorDetail(row), context);
        return [
          { type: "notice", text: `代理报错：${detail || status}`, error: true },
          { type: "turn_end" },
        ];
      }
      return [];
    }

    if (kind === "ActionEvent") {
      if (row.source !== undefined && row.source !== "agent") return [];
      const toolName =
        typeof row.tool_name === "string" && row.tool_name !== "" ? row.tool_name : "action";
      const callId = typeof row.tool_call_id === "string" ? row.tool_call_id : "";
      const thought = extractThought(row);
      const events: AgentEvent[] = [];
      if (thought !== "") events.push({ type: "thinking", text: thought });
      events.push({
        type: "tool_call",
        tool: toolName,
        callId,
        text: summarizeAction(toolName, row.action, context),
      });
      return guarded(events);
    }

    if (kind === "ObservationEvent") {
      const callId = typeof row.tool_call_id === "string" ? row.tool_call_id : "";
      if (callId === "") return [];
      return guarded([{ type: "tool_result", callId, text: extractObservationText(row) }]);
    }

    if (kind === "MessageEvent") {
      const llmMsg =
        typeof row.llm_message === "object" && row.llm_message !== null
          ? (row.llm_message as Record<string, unknown>)
          : undefined;
      const source =
        typeof row.source === "string" ? row.source : llmMsg?.role === "user" ? "user" : "agent";
      if (source === "user") return [];
      const extracted = extractTextBlocks(llmMsg?.content ?? row.content);
      const reasoning =
        typeof llmMsg?.reasoning_content === "string" && llmMsg.reasoning_content !== ""
          ? llmMsg.reasoning_content
          : typeof row.reasoning_content === "string" && row.reasoning_content !== ""
            ? row.reasoning_content
            : extracted.thinking;
      const events: AgentEvent[] = [];
      if (reasoning !== "") events.push({ type: "thinking", text: reasoning });
      if (extracted.text !== "") events.push({ type: "text", text: extracted.text });
      return events.length === 0 ? [] : guarded(events);
    }

    if (kind === "PauseEvent") {
      inTurn = false;
      return [{ type: "turn_end" }];
    }

    if (kind === "AgentErrorEvent") {
      const callId = typeof row.tool_call_id === "string" ? row.tool_call_id : "";
      const rawErr = extractErrorDetail(row);
      if (callId !== "") {
        return guarded([{ type: "tool_result", callId, text: rawErr }]);
      }
      inTurn = false;
      const detail = sanitizeOpenhandsText(rawErr, context);
      return [
        { type: "notice", text: `代理报错：${detail || "执行异常"}`, error: true },
        { type: "turn_end" },
      ];
    }

    noteUnknown(kind);
    return [];
  };
}

function formatOpenhandsCommand(command: PlatformCommand): string | undefined {
  if (command.type === "interrupt") return JSON.stringify({ type: "interrupt" });
  if (command.type === "message") {
    const attachments = command.attachments ?? [];
    const suffix =
      attachments.length === 0
        ? ""
        : `\n\n附件（按路径读）：\n${attachments.map((item) => `- ${item.name}：${item.path}`).join("\n")}`;
    return JSON.stringify({ type: "message", text: `${command.text}${suffix}` });
  }
  return undefined;
}

export const openhandsAdapter: Adapter = {
  id: "openhands",
  resumeAtLaunch: true,
  interruptBeforeStop: true,
  wantsStderr: false,
  prepare: () => ({ command: [] }),
  handshake: () => [],
  formatCommand: formatOpenhandsCommand,
  interruptLine: () => JSON.stringify({ type: "interrupt" }),
  createParser: createOpenhandsParser,
  connect: (input) =>
    connectOpenhandsBridge({
      ...input,
      systemPromptAppend: input.kind === "sandbox" ? OPENHANDS_SANDBOX_PROMPT : "",
    }),
};
