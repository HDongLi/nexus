import { describe, expect, it } from "vitest";
import {
  createOpenhandsParser,
  OPENHANDS_SANDBOX_PROMPT,
  openhandsAdapter,
  sanitizeOpenhandsText,
  summarizeAction,
} from "./adapter-openhands.ts";
import type { AgentEvent } from "./adapter.ts";

/**
 * OpenHands 适配器录制样本契约单测（2026-12-10 T-0113 设计 1A §2.3 & §6.2，严守 A-27）：
 * 表驱动核对真实事件帧序列 → AgentEvent[] 精确相等、PROJECTS_ROOT / DATA_DIR 双重路径脱敏、
 * 用户回显去重、增量碎片忽略、错误分级映射及未知事件单次记日志。
 */

const PROJECTS_ROOT = "/srv/nexus-data/projects";
const DATA_DIR = "/srv/nexus-data/state";
const WORKSPACE_CWD = "/srv/nexus-data/projects/.workspaces/00000000-0000-4000-8000-000000000001";

describe("OpenHands 事件帧序列 → AgentEvent[] 映射（§2.3）", () => {
  it("完整一轮：首帧状态就绪 → 用户回显丢弃 → 运行态 → 流式碎片忽略 → 思考与工具调用 → 工具结果 → 完整回复 → 空闲收尾", () => {
    const parser = createOpenhandsParser({
      cwd: WORKSPACE_CWD,
      projectsRoot: PROJECTS_ROOT,
      dataDir: DATA_DIR,
    });
    const frames = [
      { kind: "ConversationStateUpdateEvent", execution_status: "idle" },
      {
        kind: "MessageEvent",
        source: "user",
        llm_message: { role: "user", content: [{ type: "text", text: "看一下架构" }] },
      },
      { kind: "ConversationStateUpdateEvent", key: "execution_status", value: "running" },
      { kind: "StreamingDeltaEvent", delta: "正在" },
      {
        kind: "ActionEvent",
        source: "agent",
        thought: [{ type: "text", text: "先读入口说明" }],
        tool_name: "file_editor",
        tool_call_id: "call_01",
        action: { command: "view", path: `${WORKSPACE_CWD}/src/index.ts` },
      },
      {
        kind: "ObservationEvent",
        tool_call_id: "call_01",
        observation: { content: "export const ok = true;\n// 原样多行保留 🚀" },
      },
      { kind: "Condensation", summary: "compressed" },
      {
        kind: "MessageEvent",
        source: "agent",
        llm_message: {
          role: "assistant",
          reasoning_content: "梳理完毕",
          content: [{ type: "text", text: "入口在 `src/index.ts`，共 2 行。" }],
        },
      },
      {
        kind: "ConversationStateUpdateEvent",
        key: "full_state",
        value: { execution_status: "finished" },
      },
    ];

    const actual: AgentEvent[] = frames.flatMap((frame) => parser(JSON.stringify(frame)));
    expect(actual).toEqual([
      { type: "ready" },
      { type: "turn_start" },
      { type: "thinking", text: "先读入口说明" },
      { type: "tool_call", tool: "file_editor", callId: "call_01", text: "src/index.ts" },
      {
        type: "tool_result",
        callId: "call_01",
        text: "export const ok = true;\n// 原样多行保留 🚀",
      },
      { type: "thinking", text: "梳理完毕" },
      { type: "text", text: "入口在 `src/index.ts`，共 2 行。" },
      { type: "turn_end" },
    ]);
  });

  it("ActionEvent 或 MessageEvent 在 !inTurn 时自动前置补 turn_start；PauseEvent 后跟 paused 状态更新不重复出 turn_end", () => {
    const parser = createOpenhandsParser({ cwd: WORKSPACE_CWD });
    expect(
      parser(JSON.stringify({ kind: "ConversationStateUpdateEvent", execution_status: "paused" })),
    ).toEqual([{ type: "ready" }]);
    expect(
      parser(
        JSON.stringify({
          kind: "MessageEvent",
          source: "agent",
          llm_message: { role: "assistant", content: "直接答复" },
        }),
      ),
    ).toEqual([{ type: "turn_start" }, { type: "text", text: "直接答复" }]);
    expect(parser(JSON.stringify({ kind: "PauseEvent", source: "user" }))).toEqual([
      { type: "turn_end" },
    ]);
    expect(
      parser(JSON.stringify({ kind: "ConversationStateUpdateEvent", execution_status: "paused" })),
    ).toEqual([]);
  });

  it("AgentErrorEvent 区分工具级（带 tool_call_id）与回合级（无 tool_call_id），error/stuck 状态同步脱敏路径", () => {
    const parser = createOpenhandsParser({
      cwd: WORKSPACE_CWD,
      projectsRoot: PROJECTS_ROOT,
      dataDir: DATA_DIR,
    });
    parser(JSON.stringify({ kind: "ConversationStateUpdateEvent", execution_status: "running" }));

    // 工具级报错：落 tool_result，不终止回合
    expect(
      parser(
        JSON.stringify({
          kind: "AgentErrorEvent",
          tool_call_id: "call_err_1",
          error: "File not found",
        }),
      ),
    ).toEqual([{ type: "tool_result", callId: "call_err_1", text: "File not found" }]);

    // 回合级故障：脱敏路径 + 首行 ≤ 200 码点 + turn_end
    const turnErr = parser(
      JSON.stringify({
        kind: "AgentErrorEvent",
        error: `LLM crash at ${PROJECTS_ROOT}/secret and ${DATA_DIR}/attachments/a.png\nstack line 2`,
      }),
    );
    expect(turnErr).toEqual([
      { type: "notice", text: "代理报错：LLM crash at secret and <attachment>/a.png", error: true },
      { type: "turn_end" },
    ]);

    // stuck 状态更新同样映射为报错 + turn_end
    parser(JSON.stringify({ kind: "ConversationStateUpdateEvent", execution_status: "running" }));
    const stuck = parser(
      JSON.stringify({
        kind: "ConversationStateUpdateEvent",
        execution_status: "stuck",
        detail: `looping in ${WORKSPACE_CWD}/foo.ts`,
      }),
    );
    expect(stuck).toEqual([
      { type: "notice", text: "代理报错：looping in foo.ts", error: true },
      { type: "turn_end" },
    ]);
  });

  it("NexusResumeFailed 映射为 resume_failed；未知 kind 每会话仅记一次结构化日志", () => {
    const logs: Array<{ info: Record<string, unknown>; message: string }> = [];
    const parser = createOpenhandsParser({
      log: (info, message) => logs.push({ info, message }),
    });
    expect(parser(JSON.stringify({ kind: "NexusResumeFailed" }))).toEqual([
      { type: "resume_failed" },
    ]);
    expect(parser(JSON.stringify({ kind: "BrandNewInternalEvent", foo: 1 }))).toEqual([]);
    expect(parser(JSON.stringify({ kind: "BrandNewInternalEvent", foo: 2 }))).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.info).toEqual({ kind: "BrandNewInternalEvent" });
  });
});

describe("summarizeAction 与双重路径脱敏（A-06 / A-42，≤ 200 码点）", () => {
  const ctx = { cwd: WORKSPACE_CWD, projectsRoot: PROJECTS_ROOT, dataDir: DATA_DIR };

  it("文件工具转相对路径，附件路径脱敏为 <attachment>/文件名，绝不泄露 PROJECTS_ROOT 或 DATA_DIR", () => {
    expect(
      summarizeAction(
        "file_editor",
        { command: "str_replace", path: `${WORKSPACE_CWD}/modules/a.ts` },
        ctx,
      ),
    ).toBe("modules/a.ts");

    expect(
      summarizeAction(
        "file_editor",
        { command: "view", path: `${DATA_DIR}/attachments/9911-spec.pdf` },
        ctx,
      ),
    ).toBe("<attachment>/9911-spec.pdf");

    const bashSummary = summarizeAction(
      "terminal",
      {
        command: `diff -u ${WORKSPACE_CWD}/a.ts ${DATA_DIR}/attachments/ patch.diff && echo ${PROJECTS_ROOT}\nsecond line`,
      },
      ctx,
    );
    expect(bashSummary).not.toContain(PROJECTS_ROOT);
    expect(bashSummary).not.toContain(DATA_DIR);
    expect(bashSummary).not.toContain("\n");
  });

  it("超长四字节码点严格截断至 200 码点且不劈裂代理对", () => {
    const longEmoji = "🚀".repeat(240);
    const out = sanitizeOpenhandsText(longEmoji, ctx);
    expect([...out].length).toBe(200);
  });
});

describe("openhandsAdapter 命令格式化与沙盒 6 键回执系统提示（§2.2 & §2.4）", () => {
  it("formatCommand 仅在发往代理的电文尾部附附件路径；OPENHANDS_SANDBOX_PROMPT 声明 6 键回执且不含密钥", () => {
    const msg = openhandsAdapter.formatCommand({
      type: "message",
      text: "请分析截图",
      attachments: [{ id: "att-1", name: "screen.png", path: "/data/attachments/att-1.png" }],
    });
    expect(JSON.parse(msg ?? "{}")).toEqual({
      type: "message",
      text: "请分析截图\n\n附件（按路径读）：\n- screen.png：/data/attachments/att-1.png",
    });
    expect(openhandsAdapter.formatCommand({ type: "resume", contextId: "c1" })).toBeUndefined();
    expect(openhandsAdapter.interruptLine()).toBe(JSON.stringify({ type: "interrupt" }));
    expect(OPENHANDS_SANDBOX_PROMPT).toContain("POST /api/v1/receipts");
    expect(OPENHANDS_SANDBOX_PROMPT).toContain("NEXUS_SESSION_CREDENTIAL");
    expect(OPENHANDS_SANDBOX_PROMPT).toContain("status, report, asks?, emits?, text?, audience?");
  });
});
