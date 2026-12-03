import type { Adapter, AdapterAssistant } from "./adapter.ts";
import { formatCommand, parseAgentLine } from "./adapter.ts";
import { claudeCodeAdapter } from "./adapter-claude.ts";
import type { AssistantAdapter } from "./assistant-rules.ts";

/**
 * 适配器的登记处（设计 04b「适配器的接缝」，2026-12-02 T-0068）：助手表上 `adapter` 列的每一种在这里有一个。
 * 一种一个文件：通用线协议的就在本文件（它没有别的状态），Claude Code 的在 adapter-claude.ts。
 * 规则表（assistant-rules.ts）只认 `ndjson`、`claude-code` 两个编号，登记处的键就是那个并集——少登记一种，
 * 类型检查当场红。
 */

/** 通用线协议（ndjson）的适配器：今天 adapter.ts 里的东西原样搬过来，假助手和测试里的线协议一个字不变。 */
const ndjsonAdapter: Adapter = {
  id: "ndjson",
  resumeAtLaunch: false,
  prepare: ({ assistant }) => ({ command: assistant.command }),
  handshake: () => [],
  formatCommand: (command) => formatCommand(command),
  interruptLine: () => formatCommand({ type: "interrupt" }),
  createParser: () => (line) => {
    const event = parseAgentLine(line);
    return event === undefined ? [] : [event];
  },
  wantsStderr: false,
};

const REGISTRY: Record<AssistantAdapter, Adapter> = {
  ndjson: ndjsonAdapter,
  "claude-code": claudeCodeAdapter,
};

/** 按编号找适配器；表上有检查约束，找不到只可能是老数据或手改的行——调用方按「拉不起来」处理。 */
export function findAdapter(id: string): Adapter | undefined {
  return (REGISTRY as Record<string, Adapter | undefined>)[id];
}

/** 适配器要看的助手配置：库里的行（command 是 jsonb）翻成它认的形状。 */
export function adapterAssistantOf(assistant: {
  command: unknown;
  model: string;
  effort: string;
}): AdapterAssistant {
  return {
    command: Array.isArray(assistant.command) ? (assistant.command as string[]) : [],
    model: assistant.model,
    effort: assistant.effort,
  };
}
