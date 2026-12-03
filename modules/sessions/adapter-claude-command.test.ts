import { describe, expect, it } from "vitest";
import {
  buildClaudeCommand,
  claudeCodeAdapter,
  relativize,
  summarizeToolUse,
} from "./adapter-claude.ts";
import { findAdapter } from "./adapters.ts";
import { ASSISTANT_ADAPTERS } from "./assistant-rules.ts";

/**
 * Claude Code 适配器的另一半单元测试（2026-12-02 T-0068；和样本测试分在两个文件只因为铁律 8 的行数上限）：
 * 命令行按会话种类拼（表驱动）、反方向的几行（人的消息、打断、握手）、摘要的零件、登记处。
 */
describe("命令行按会话种类拼（设计 04b「命令行」的表）", () => {
  const BASE = [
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
  ];
  const U = "7b565ada-7754-4d9b-bdc1-b35f47fc0893";
  const assistant = { command: ["claude"], model: "", effort: "" };

  it.each([
    [
      "说会话，首次启动",
      { kind: "main", contextId: U, resume: undefined },
      [...BASE, "--tools", "Read,Glob,Grep", "--session-id", U],
    ],
    [
      "聊天位同说会话",
      { kind: "chat", contextId: U, resume: undefined },
      [...BASE, "--tools", "Read,Glob,Grep", "--session-id", U],
    ],
    [
      "说会话，有轨迹",
      { kind: "main", contextId: U, resume: U },
      [...BASE, "--tools", "Read,Glob,Grep", "--resume", U],
    ],
    [
      "沙盒，首次启动",
      { kind: "sandbox", contextId: U, resume: undefined },
      [...BASE, "--permission-mode", "bypassPermissions", "--session-id", U],
    ],
    [
      "沙盒，有轨迹",
      { kind: "sandbox", contextId: U, resume: U },
      [...BASE, "--permission-mode", "bypassPermissions", "--resume", U],
    ],
    [
      "试一下：工具全关、不带续接",
      { kind: "probe", contextId: undefined, resume: undefined },
      [...BASE, "--tools", ""],
    ],
  ] as const)("%s", (_name, input, tail) => {
    expect(
      claudeCodeAdapter.prepare({
        assistant,
        contextId: input.contextId,
        resume: input.resume,
        kind: input.kind,
      }).command,
    ).toEqual(["claude", ...tail]);
  });

  it("模型和用力程度：留空就不带；带了排在续接之前", () => {
    expect(
      buildClaudeCommand({
        executable: "claude",
        kind: "main",
        contextId: U,
        resume: undefined,
        model: "sonnet",
        effort: "high",
      }),
    ).toEqual([
      "claude",
      ...BASE,
      "--tools",
      "Read,Glob,Grep",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--session-id",
      U,
    ]);
    expect(
      buildClaudeCommand({
        executable: "claude",
        kind: "sandbox",
        contextId: U,
        resume: U,
        model: "",
        effort: "low",
      }),
    ).toEqual([
      "claude",
      ...BASE,
      "--permission-mode",
      "bypassPermissions",
      "--effort",
      "low",
      "--resume",
      U,
    ]);
  });

  it("试一下：可选项里只带模型；续接不再走标准输入", () => {
    expect(
      buildClaudeCommand({
        executable: "claude",
        kind: "probe",
        contextId: U,
        resume: U,
        model: "opus",
        effort: "max",
      }),
    ).toEqual(["claude", ...BASE, "--tools", "", "--model", "opus"]);
    expect(claudeCodeAdapter.resumeAtLaunch).toBe(true);
    expect(claudeCodeAdapter.formatCommand({ type: "resume", contextId: U })).toBeUndefined();
    expect(claudeCodeAdapter.formatCommand({ type: "interrupt" })).toBeUndefined();
  });

  it("可执行文件取 command 的第一项；管理员多配的参数不带（规则层本就不许）", () => {
    expect(
      buildClaudeCommand({
        executable: "/usr/local/bin/claude",
        kind: "main",
        contextId: U,
        resume: undefined,
        model: "",
        effort: "",
      }).slice(0, 2),
    ).toEqual(["/usr/local/bin/claude", "-p"]);
  });
});

describe("反方向的几行", () => {
  it("人的消息写成 user 行；附件在正文后面列名字和路径", () => {
    expect(claudeCodeAdapter.formatCommand({ type: "message", text: "看这两张" })).toBe(
      '{"type":"user","message":{"role":"user","content":"看这两张"}}',
    );
    const line = claudeCodeAdapter.formatCommand({
      type: "message",
      text: "看这两张",
      attachments: [{ path: "/data/attachments/a.png", name: "一.png", id: "a" }],
    });
    expect(line).toBe(
      '{"type":"user","message":{"role":"user","content":"看这两张\\n\\n附件（按路径读）：\\n- 一.png：/data/attachments/a.png"}}',
    );
  });

  it("打断是 control_request，编号带平台的前缀", () => {
    const parsed = JSON.parse(claudeCodeAdapter.interruptLine() ?? "{}") as {
      type: string;
      request_id: string;
      request: { subtype: string };
    };
    expect(parsed).toEqual({
      type: "control_request",
      request_id: expect.stringMatching(/^nexus-interrupt-/),
      request: { subtype: "interrupt" },
    });
  });

  it("握手是 control_request initialize，每次的编号不同", () => {
    const first = claudeCodeAdapter.handshake();
    expect(first).toHaveLength(1);
    const parsed = JSON.parse(first[0] ?? "{}") as { type: string; request: { subtype: string } };
    expect(parsed.type).toBe("control_request");
    expect(parsed.request.subtype).toBe("initialize");
    expect(claudeCodeAdapter.handshake()[0]).not.toBe(first[0]);
  });
});

describe("摘要的几个零件", () => {
  it("工作目录下的路径写成相对的；别处的原样", () => {
    const cwd = process.platform === "win32" ? "C:\\Work\\proj" : "/work/proj";
    const sep = process.platform === "win32" ? "\\" : "/";
    expect(relativize(`${cwd}${sep}src${sep}a.ts`, cwd)).toBe(`src${sep}a.ts`);
    expect(relativize(`${cwd}${sep}a.ts`, `${cwd}${sep}..${sep}other`)).toBe(`${cwd}${sep}a.ts`);
    expect(relativize("/elsewhere/a.ts", cwd)).toBe("/elsewhere/a.ts");
    expect(relativize("a.ts", undefined)).toBe("a.ts");
  });

  it("Bash 给命令的首行；别的工具给入参的 JSON；至多 200 个码点", () => {
    expect(
      summarizeToolUse({ name: "Bash", input: { command: "echo 1\necho 2" } }, undefined),
    ).toBe("echo 1");
    expect(
      summarizeToolUse(
        { name: "WebFetch", input: { url: "https://example.invalid", prompt: "读" } },
        undefined,
      ),
    ).toBe('{"url":"https://example.invalid","prompt":"读"}');
    const long = summarizeToolUse(
      { name: "Grep", input: { pattern: "字".repeat(500) } },
      undefined,
    );
    expect([...long]).toHaveLength(200);
    expect(summarizeToolUse({ name: "Read", input: {} }, undefined)).toBe("");
  });
});

describe("登记处", () => {
  it("规则表认的每一种都有适配器；通用线协议的解析器还是原来的 parseAgentLine", () => {
    for (const id of ASSISTANT_ADAPTERS) expect(findAdapter(id)?.id).toBe(id);
    expect(findAdapter("nope")).toBeUndefined();
    const ndjson = findAdapter("ndjson");
    expect(ndjson?.resumeAtLaunch).toBe(false);
    expect(ndjson?.wantsStderr).toBe(false);
    expect(ndjson?.createParser()('{"type":"ready"}')).toEqual([{ type: "ready" }]);
    expect(ndjson?.createParser()("noise")).toEqual([]);
    expect(ndjson?.createParser()('{"type":"tool_call","tool":"read_file","callId":"c1"}')).toEqual(
      [{ type: "tool_call", tool: "read_file", callId: "c1" }],
    );
  });
});
