/**
 * 线协议与通用 NDJSON 的解析（设计 04「进程」）。
 *
 * 代理进程向标准输出一行一个事件：ready、turn_start、text、thinking、tool_call（带 tool、callId）、
 * tool_result（带 callId）、turn_end。平台向标准输入一行一个命令：resume（续接的上下文标识）、
 * message（正文 + 附件的结构化字段）、interrupt。
 *
 * 退出不靠输出：进程退出事件就是退出（A-21）。2026-12-02 T-0068 起一种助手一个适配器（adapters.ts 登记），
 * 这里留的是线协议本身和通用线协议的解析；每种适配器配一份录好的输出样本一致性测试（A-27）——
 * 通用线协议的在 adapter.test.ts，Claude Code 的在 adapter-claude.test.ts。
 *
 * 线协议 2026-12-02 只增三样（设计 04b「适配器的接缝」）：tool_call 可带 text（适配器派生的一行摘要）、
 * notice（平台写的系统条目）、resume_failed（续不上，监管器换标识重起一次）。假助手不发这三样，行为不变。
 */

/** 代理向平台说的事件（stdout 的一行翻成零个、一个或几个）。 */
export type AgentEvent =
  | { type: "ready" }
  | { type: "turn_start" }
  | { type: "turn_end" }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; tool: string; callId: string; text?: string }
  | { type: "tool_result"; callId: string; text?: string }
  /** 平台写的系统条目：接口在重试、这一轮出了错、有动作被拒。error 为真的是「这一轮出了错」（试一下靠它判连不上模型）。 */
  | { type: "notice"; text: string; error?: boolean }
  /** 续接不上原来的对话（规格 A-20 勘误）：监管器记一条说明、换标识重起一次。 */
  | { type: "resume_failed" };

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

/** 一个进程一个的解析器：一行输出翻成零个或多个事件，带状态。 */
export type AgentParser = (line: string) => AgentEvent[];

/**
 * createParser 的来路（2026-12-02 T-0068 实现定下，设计里没给）：工具调用摘要要把工作目录下的路径写成相对的
 * （设计 04b 待裁点 12，所以要知道 cwd）；不认识的输出行要进日志，解析器自己没有日志器。
 */
export interface ParserContext {
  cwd?: string | undefined;
  log?(info: Record<string, unknown>, message: string): void;
}

/** 适配器要看的助手配置：可执行文件加固定参数、两项可省的设置（Claude Code 的模型与用力程度）。库里的行、接口上的十三键都满足它。 */
export interface AdapterAssistant {
  readonly command: readonly string[];
  readonly model: string;
  readonly effort: string;
}

/** 会话的种类对适配器说的四种：说会话两种、沙盒、试一下（试一下不是会话，工具全关）。 */
export type AdapterKind = "main" | "chat" | "sandbox" | "probe";

/**
 * 一种助手和平台之间的翻译（规格 A-27；设计 04b「适配器的接缝」）。每个适配器一个文件，登记在 adapters.ts。
 * 名字不叫 AssistantAdapter：那个名字 T-0067 已经给了助手表上「用哪一种」的编号（assistant-rules.ts），
 * 页面在用，这里不重名（2026-12-02）。
 */
export interface Adapter {
  readonly id: "ndjson" | "claude-code";
  /** 续接是在拉起时决定的（写进命令行）：这种适配器不再收标准输入上的 resume 命令。 */
  readonly resumeAtLaunch: boolean;
  /** 拉起之前：把助手配置、会话种类、要不要续接翻成命令行。环境另由 buildAgentEnv 拼。 */
  prepare(input: {
    assistant: AdapterAssistant;
    kind: AdapterKind;
    /** 会话的上下文标识：首次启动也要它（Claude Code 的 --session-id）；试一下没有会话，不给。 */
    contextId: string | undefined;
    /** 有历史、要续接时的上下文标识；undefined 是首次启动、不续接，或续不上之后的重起。 */
    resume: string | undefined;
  }): { command: readonly string[] };
  /** 拉起之后先写进标准输入的几行（握手）；没有就空数组。 */
  handshake(): readonly string[];
  /** 平台的命令翻成要写进去的一行；这个适配器不认的回 undefined。 */
  formatCommand(command: PlatformCommand): string | undefined;
  /** 打断：要写进去的那一行。不支持的回 undefined（监管器照旧结束进程）。 */
  interruptLine(): string | undefined;
  /** 一行输出翻成零个或多个事件。带状态：一个进程一个解析器。 */
  createParser(context?: ParserContext): AgentParser;
  /** 要不要看它的标准错误（只留着排障用，设计 04b「退出之前的话」）。 */
  readonly wantsStderr: boolean;
  /**
   * 停止之前先打断本轮（设计 04b「停止」）：Claude Code 实测 6 毫秒就取消在途的模型请求，省下的是真钱。
   * 缺省假：通用线协议的停止序列一个字节不变（A-64 的「本轮中断」系统条目靠进程带着工作态退出来记）。
   */
  readonly interruptBeforeStop?: boolean;
}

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
        ? {
            type: "tool_call",
            tool: event.tool,
            callId: event.callId,
            // 摘要可省（2026-12-02 T-0068 只增）：带了就原样进条目，假助手不发、线上的形状不变。
            ...(typeof text === "string" ? { text } : {}),
          }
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

/**
 * 标准错误的环形缓冲（设计 04b「退出之前的话」）：只留末尾至多 maxChars 个字符。
 * 进程没就绪就退出时，全文连同会话编号进日志，第一行另记成系统条目。
 */
export class StderrRing {
  private buffer = "";
  private readonly maxChars: number;

  constructor(maxChars = 2048) {
    this.maxChars = maxChars;
  }

  push(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > this.maxChars) this.buffer = this.buffer.slice(-this.maxChars);
  }

  /** 现在留着的全文（可能为空串）。 */
  text(): string {
    return this.buffer;
  }
}
