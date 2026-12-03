/**
 * 假的 Claude Code 的「话」（2026-12-02 T-0068）：它往标准输出交的每一行，照设计 04b 文末「实测记录」的原文写。
 * 从 fake-claude.ts 拆出只因为铁律 8 的行数上限；那个脚本是入口（`node fake-claude.ts`，Node 24 直接运行 .ts）。
 * 这里只有纯函数和往标准输出写字，不碰文件、不读环境。
 */

import { join } from "node:path";

/** 命令行里平台拼的那些旗标。 */
export interface Flags {
  tools: string[] | undefined;
  permissionMode: string;
  model: string;
  sessionId: string | undefined;
  resume: string | undefined;
}

export function parseFlags(argv: readonly string[]): Flags {
  const take = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const tools = take("--tools");
  return {
    tools: tools === undefined ? undefined : tools === "" ? [] : tools.split(","),
    permissionMode: take("--permission-mode") ?? "default",
    model: take("--model") ?? "fake-model",
    sessionId: take("--session-id"),
    resume: take("--resume"),
  };
}

export interface ResultInput {
  isError?: boolean;
  terminalReason?: string;
  result?: string;
  denials?: unknown[];
  errors?: string[];
}

/** 一个会话的话：带着旗标和会话编号，记着 result 的序号。 */
export interface Speaker {
  /** 每轮消息到达后的那一行 system/init。 */
  init(): void;
  /** 一行 assistant：一个内容块一行（实测的形状）。 */
  assistant(block: Record<string, unknown>, extra?: Record<string, unknown>): void;
  /** 一行 user，带 tool_result 块（工具调用结束）。 */
  toolResult(callId: string, content: unknown, isError?: boolean): void;
  /** 一行 result（本轮结束）。 */
  result(input: ResultInput): void;
  /** 一个回合的正文部分：按暗号演，回这一轮要说的话。 */
  act(text: string, history: readonly string[]): string;
  /** 控制请求的回应。 */
  controlResponse(requestId: string | undefined, response: Record<string, unknown>): void;
  /** 被打断：合成的 user 文本行、被打断的 result（进程留着）。 */
  interrupted(): void;
}

export function createSpeaker(flags: Flags, sessionId: string): Speaker {
  let resultIndex = 0;
  const send = (line: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify(line)}\n`);
  };
  return {
    init() {
      const tools =
        flags.tools ??
        (flags.permissionMode === "bypassPermissions" ? ["Bash", "Edit", "Read", "Write"] : []);
      send({
        type: "system",
        subtype: "init",
        cwd: process.cwd(),
        session_id: sessionId,
        tools,
        mcp_servers: [],
        model: flags.model,
        permissionMode: flags.permissionMode,
        apiKeySource: "none",
        claude_code_version: "fake-2.1.318",
        output_style: "default",
      });
    },
    assistant(block, extra = {}) {
      send({
        type: "assistant",
        message: {
          id: `msg_${String(Date.now())}`,
          type: "message",
          role: "assistant",
          model: flags.model,
          content: [block],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
          context_management: null,
        },
        parent_tool_use_id: null,
        session_id: sessionId,
        ...extra,
      });
    },
    toolResult(callId, content, isError = false) {
      send({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              tool_use_id: callId,
              type: "tool_result",
              content,
              ...(isError ? { is_error: true } : {}),
            },
          ],
        },
        parent_tool_use_id: null,
        session_id: sessionId,
      });
    },
    result(input) {
      // 实测的形状：被打断的 subtype 是 error_during_execution；认证不通那次是 success——不能靠 subtype 判出错。
      const subtype =
        input.terminalReason === "api_error"
          ? "success"
          : input.isError
            ? "error_during_execution"
            : "success";
      send({
        type: "result",
        duration_api_ms: 1,
        stop_reason: input.isError ? null : "end_turn",
        session_id: sessionId,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        permission_denials: input.denials ?? [],
        terminal_reason:
          input.terminalReason ?? (input.isError ? "error_during_execution" : "completed"),
        is_error: input.isError === true,
        num_turns: 1,
        subtype,
        api_error_status: null,
        ...(input.result === undefined ? {} : { result: input.result }),
        ...(input.errors === undefined ? {} : { errors: input.errors }),
        result_index: resultIndex,
      });
      resultIndex += 1;
    },
    act(text, history) {
      if (text.includes("FAKE_THINK"))
        this.assistant({ type: "thinking", thinking: "先想一想", signature: "fake-signature" });
      if (text.includes("FAKE_TOOL")) {
        this.assistant({
          type: "tool_use",
          id: "call_read-1",
          name: "Read",
          input: { file_path: join(process.cwd(), "sample.txt") },
        });
        this.toolResult("call_read-1", "1\talpha\n2\tbravo\n");
        this.assistant({
          type: "tool_use",
          id: "call_bash-1",
          name: "Bash",
          input: { command: "printf done > out.txt\necho ok", description: "两行命令" },
        });
        this.toolResult("call_bash-1", [{ type: "text", text: "ok" }]);
        for (let i = 0; i < 300; i += 1)
          send({ type: "system", subtype: "thinking_tokens", session_id: sessionId, count: i });
        send({ type: "system", subtype: "status", session_id: sessionId });
        send({ type: "stream_event", event: { type: "message_stop" } });
      }
      if (text.includes("FAKE_DENIED")) {
        const denied =
          "Permission to use Write has been denied because Claude Code is running in don't ask mode. …";
        this.assistant({
          type: "tool_use",
          id: "call_write-1",
          name: "Write",
          input: { file_path: join(process.cwd(), "out.txt"), content: "done" },
        });
        send({
          type: "system",
          subtype: "permission_denied",
          tool_name: "Write",
          tool_use_id: "call_write-1",
          decision_reason_type: "mode",
          message: denied,
          session_id: sessionId,
        });
        this.toolResult("call_write-1", denied, true);
        return "写不了";
      }
      if (text.includes("FAKE_PREVIOUS"))
        return `上一句是：${history[history.length - 1] ?? "（没有上一句）"}`;
      if (text.includes("只回复一个字")) return "好";
      return text;
    },
    controlResponse(requestId, response) {
      send({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
      });
    },
    interrupted() {
      send({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: "[Request interrupted by user]" }],
        },
        parent_tool_use_id: null,
        session_id: sessionId,
      });
      this.result({
        isError: true,
        terminalReason: "aborted_streaming",
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
      });
    },
  };
}
