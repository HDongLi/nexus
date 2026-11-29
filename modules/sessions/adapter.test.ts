import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatCommand, LineBuffer, parseAgentLine } from "./adapter.ts";

/**
 * NDJSON 适配器的一致性测试（规格 A-27 的验收：录好的输出样本和期望的事件序列，断言逐项相等）。
 * 真助手的适配器以后一种一个文件进来，每种配一份样本——这道测试是它们的样板（设计 04「进程」）。
 */

/** 一份录好的输出样本：一段会话里代理可能交出的每一行。 */
const RECORDED_OUTPUT = [
  '{"type":"ready"}',
  '{"type":"turn_start"}',
  '{"type":"thinking","text":"我先看看目录"}',
  '{"type":"tool_call","tool":"read_file","callId":"call-1"}',
  '{"type":"tool_result","callId":"call-1","text":"文件内容"}',
  '{"type":"text","text":"第一段话"}',
  '{"type":"text","text":"第二段话"}',
  '{"type":"turn_end"}',
];

/** 期望的事件序列：逐项相等，翻译错一点就丢事件或重事件（A-27 的把关理由）。 */
const EXPECTED_EVENTS = [
  { type: "ready" },
  { type: "turn_start" },
  { type: "thinking", text: "我先看看目录" },
  { type: "tool_call", tool: "read_file", callId: "call-1" },
  { type: "tool_result", callId: "call-1", text: "文件内容" },
  { type: "text", text: "第一段话" },
  { type: "text", text: "第二段话" },
  { type: "turn_end" },
];

describe("录好的样本翻成期望的事件序列（A-27）", () => {
  it("逐项相等", () => {
    const events = RECORDED_OUTPUT.map(parseAgentLine);
    expect(events).toEqual(EXPECTED_EVENTS);
  });

  it("text 交出的文本一字不差（A-34：含中文、空行、制表符、四字节字符、一行一万字）", () => {
    const exact = "第一行\n\n\t第三行有制表符\n𝄞𝄞𝄞" + "字".repeat(10_000);
    const line = JSON.stringify({ type: "text", text: exact });
    const event = parseAgentLine(line);
    expect(event).toEqual({ type: "text", text: exact });
  });
});

describe("不是事件的一行不翻（代理会打印自己的日志）", () => {
  it("不是 JSON、类型不认识、形状不对，都回 undefined", () => {
    expect(parseAgentLine("这不是 JSON")).toBeUndefined();
    expect(parseAgentLine('{"type":"teleport"}')).toBeUndefined();
    expect(parseAgentLine('{"type":"text"}')).toBeUndefined();
    expect(parseAgentLine('{"type":"tool_call","tool":"x"}')).toBeUndefined();
    expect(parseAgentLine('{"type":"tool_result"}')).toBeUndefined();
    expect(parseAgentLine("null")).toBeUndefined();
    expect(parseAgentLine('{"type":"text","text":42}')).toBeUndefined();
  });

  it("tool_result 的 text 可省", () => {
    expect(parseAgentLine('{"type":"tool_result","callId":"call-2"}')).toEqual({
      type: "tool_result",
      callId: "call-2",
    });
  });
});

describe("平台的命令写成一行", () => {
  it("message 带正文；resume 带上下文标识；interrupt 只有类型", () => {
    expect(formatCommand({ type: "message", text: "你好" })).toBe(
      '{"type":"message","text":"你好"}',
    );
    expect(formatCommand({ type: "resume", contextId: "ctx-1" })).toBe(
      '{"type":"resume","contextId":"ctx-1"}',
    );
    expect(formatCommand({ type: "interrupt" })).toBe('{"type":"interrupt"}');
  });

  it("message 的附件是结构化字段（2026-11-29，审查 D-01）：路径、名字、编号各归各，正文不带路径", () => {
    const line = formatCommand({
      type: "message",
      text: "看这两张",
      attachments: [
        { path: join("data", "attachments", "id-1.png"), name: "一.png", id: "id-1" },
        { path: join("data", "attachments", "id-2.pdf"), name: "二.pdf", id: "id-2" },
      ],
    });
    const command = JSON.parse(line) as {
      type: string;
      text: string;
      attachments?: Array<{ path: string; name: string; id: string }>;
    };
    expect(command.text).toBe("看这两张");
    expect(command.attachments).toEqual([
      { path: join("data", "attachments", "id-1.png"), name: "一.png", id: "id-1" },
      { path: join("data", "attachments", "id-2.pdf"), name: "二.pdf", id: "id-2" },
    ]);
  });

  it("没有附件（或空数组）时 attachments 这个键整个不给", () => {
    expect(formatCommand({ type: "message", text: "没有附件" })).toBe(
      '{"type":"message","text":"没有附件"}',
    );
    expect(formatCommand({ type: "message", text: "空数组", attachments: [] })).toBe(
      '{"type":"message","text":"空数组"}',
    );
  });
});

describe("跨块收行（LineBuffer）", () => {
  it("半行、多行、无收尾换行都收得干净", () => {
    const buffer = new LineBuffer();
    expect(buffer.push('{"type":"ready"}\n{"type":"turn_')).toEqual(['{"type":"ready"}']);
    // 没带收尾换行的那行还在缓冲区里，见不到换行不交。
    expect(buffer.push('start"}\n{"type":"text","text":"完整"}')).toEqual([
      '{"type":"turn_start"}',
    ]);
    // 残尾：进程退出时缓冲区里还剩整行没换行的，flush 按一行交出去。
    expect(buffer.flush()).toBe('{"type":"text","text":"完整"}');
    expect(buffer.flush()).toBeUndefined();
  });

  it("CRLF 的行不带回车", () => {
    const buffer = new LineBuffer();
    expect(buffer.push('{"type":"ready"}\r\n')).toEqual(['{"type":"ready"}']);
  });
});
