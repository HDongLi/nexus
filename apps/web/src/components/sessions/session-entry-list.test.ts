import { describe, expect, it } from "vitest";
import type { Entry } from "../../lib/sessions.ts";
import { groupSessionEntries } from "./session-entry-list.tsx";

function makeEntry(patch: Partial<Entry> & { seq: number; kind: Entry["kind"] }): Entry {
  return {
    text: "",
    tool: "",
    callId: "",
    senderId: null,
    attachments: [],
    at: "2026-12-10T01:00:00Z",
    truncated: false,
    ...patch,
  };
}

describe("groupSessionEntries callId 工具步骤配对（设计 1B §4.2 ④）", () => {
  it("按 callId 将 tool_call 与对应 tool_result 聚合为单张 step_pair，不重复渲染结果", () => {
    const entries: Entry[] = [
      makeEntry({ seq: 1, kind: "user", text: "查看 README" }),
      makeEntry({ seq: 2, kind: "thinking", text: "准备读取文件" }),
      makeEntry({
        seq: 3,
        kind: "tool_call",
        tool: "file_editor",
        callId: "call_1",
        text: "view README.md",
      }),
      makeEntry({ seq: 4, kind: "tool_result", callId: "call_1", text: "README ok" }),
      makeEntry({ seq: 5, kind: "assistant", text: "已读取完成" }),
    ];

    const grouped = groupSessionEntries(entries);
    expect(grouped).toHaveLength(4);
    expect(grouped[0]).toMatchObject({ kind: "entry", seq: 1 });
    expect(grouped[1]).toMatchObject({ kind: "entry", seq: 2 });
    expect(grouped[2]).toMatchObject({
      kind: "step_pair",
      seq: 3,
      call: { seq: 3, tool: "file_editor", text: "view README.md" },
      result: { seq: 4, text: "README ok" },
    });
    expect(grouped[3]).toMatchObject({ kind: "entry", seq: 5 });
  });

  it("兼容尚未返回的 tool_call 与分页截断遗留的孤立 tool_result", () => {
    const entries: Entry[] = [
      makeEntry({ seq: 10, kind: "tool_result", callId: "old_call", text: "old output" }),
      makeEntry({
        seq: 11,
        kind: "tool_call",
        tool: "bash",
        callId: "pending_1",
        text: "pnpm test",
      }),
    ];
    const grouped = groupSessionEntries(entries);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({
      kind: "step_pair",
      seq: 10,
      call: undefined,
      result: { seq: 10 },
    });
    expect(grouped[1]).toMatchObject({
      kind: "step_pair",
      seq: 11,
      call: { seq: 11 },
      result: undefined,
    });
  });
});
