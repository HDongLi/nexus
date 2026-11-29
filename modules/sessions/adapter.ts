/**
 * 线协议与 NDJSON 适配器（设计 04「进程」）。
 *
 * 代理进程向标准输出一行一个事件：ready、turn_start、text、thinking、tool_call（带 tool、callId）、
 * tool_result（带 callId）、turn_end。平台向标准输入一行一个命令：resume（续接的上下文标识）、
 * message（正文 + 附件的结构化字段）、interrupt。
 *
 * 退出不靠输出：进程退出事件就是退出（A-21）。真助手的适配器以后一种一个文件进来，每种配一份
 * 录好的输出样本和期望事件序列的一致性测试（A-27）——这个通用适配器自己的样本测试在 adapter.test.ts。
 */

/** 代理向平台说的事件（stdout 的一行翻成一个）。 */
export type AgentEvent =
  | { type: "ready" }
  | { type: "turn_start" }
  | { type: "turn_end" }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; tool: string; callId: string }
  | { type: "tool_result"; callId: string; text?: string };

/**
 * 平台向代理说的命令（写成 stdout/stdin 上的一行）。message 的附件是结构化字段（路径、名字、编号各归各），
 * 正文只带人的话（2026-11-29 修订，审查 D-01：路径写在正文里会被任何回显正文的助手带回轨迹，
 * A-06/A-74 的红线就被穿了；字段分开后代理照旧按路径读文件，A-42 的意图不变）。
 */
export type PlatformCommand =
  | { type: "resume"; contextId: string }
  | {
      type: "message";
      text: string;
      /** 带附件时的结构化清单；没有附件就整个不给（空数组也省）。 */
      attachments?: ReadonlyArray<{ path: string; name: string; id: string }>;
    }
  | { type: "interrupt" };

/** 一行输出翻成一个事件；不是 JSON、不是认识的类型、形状不对，都回 undefined（代理可能打印自己的日志）。 */
export function parseAgentLine(line: string): AgentEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const event = parsed as Record<string, unknown>;
  const text = event.text;
  switch (event.type) {
    case "ready":
      return { type: "ready" };
    case "turn_start":
      return { type: "turn_start" };
    case "turn_end":
      return { type: "turn_end" };
    case "text":
      return typeof text === "string" ? { type: "text", text } : undefined;
    case "thinking":
      return typeof text === "string" ? { type: "thinking", text } : undefined;
    case "tool_call":
      return typeof event.tool === "string" && typeof event.callId === "string"
        ? { type: "tool_call", tool: event.tool, callId: event.callId }
        : undefined;
    case "tool_result":
      return typeof event.callId === "string"
        ? {
            type: "tool_result",
            callId: event.callId,
            ...(typeof text === "string" ? { text } : {}),
          }
        : undefined;
    default:
      return undefined;
  }
}

/** 一条命令写成一个要发给代理的行（换行由调用方加，保持这个函数的输出可断言）。 */
export function formatCommand(command: PlatformCommand): string {
  if (command.type === "message") {
    // 附件空着就整个不给（2026-11-29，D-01）：线上的形状稳定，读命令的一侧不用判「空数组算不算有」。
    const attachments =
      command.attachments === undefined || command.attachments.length === 0
        ? undefined
        : [...command.attachments];
    return JSON.stringify({ type: "message", text: command.text, attachments });
  }
  if (command.type === "resume")
    return JSON.stringify({ type: "resume", contextId: command.contextId });
  return JSON.stringify({ type: "interrupt" });
}

/**
 * 跨块收行：stdout 的一个 chunk 可能带着半行，两次写也可能各带半行。
 * 用一个缓冲区攒着，见到换行就交出去；残尾留在缓冲区等下一个 chunk（进程结束时的残尾按一行交，很多助手不打收尾换行）。
 */
export class LineBuffer {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      lines.push(this.buffer.slice(0, index).replace(/\r$/, ""));
      this.buffer = this.buffer.slice(index + 1);
    }
    return lines;
  }

  /** 进程结束且缓冲区还有残尾时调一次。空串不算一行。 */
  flush(): string | undefined {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest === "" ? undefined : rest;
  }
}
