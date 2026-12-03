import { describe, expect, it } from "vitest";
import type { AgentEvent, ParserContext } from "./adapter.ts";
import { claudeCodeAdapter, createClaudeParser } from "./adapter-claude.ts";

/**
 * Claude Code 适配器的一致性测试（规格 A-27 的验收：录好的输出样本和期望的事件序列，断言逐项相等）。
 * 样本是设计 04b「实测记录」（2026-12-01，Claude Code 2.1.318）里那些行的原文——省略号处补上形状相同的值；
 * 探测目录记作 <探测目录>（测试里是 PROBE_DIR）。假件（apps/api/src/testing/fake-claude.ts）照同一份原文说话。
 * 命令行、反方向的几行、摘要的零件在 adapter-claude-command.test.ts（分在两个文件只因为铁律 8 的行数上限）。
 */

const PROBE_DIR = process.platform === "win32" ? "C:\\probe\\t0058" : "/probe/t0058";
const SESSION = "bc9cc6b4-5495-4c26-b08d-c5c21eccd329";
/** 探测目录写进 JSON 样本时的转义形式（反斜杠加倍）。 */
const PROBE_DIR_JSON = JSON.stringify(PROBE_DIR).slice(1, -1);

/** 一份录好的输出，按「实测记录」的字母编目。 */
const LINES = {
  // C：最小的一次的 init（去掉 slash_commands 等长清单，键的形状不变）
  init: `{"type":"system","subtype":"init","cwd":"${PROBE_DIR_JSON}","session_id":"${SESSION}","tools":["Task","Bash","Read","Glob","Grep","Write"],"mcp_servers":[],"model":"glm-5.4[1m]","permissionMode":"default","apiKeySource":"none","claude_code_version":"2.1.318","output_style":"default","uuid":"35b61ea7-9d5c-4a33-8c0d-3f4a0f4f1b21","original_cwd":"${PROBE_DIR_JSON}","memory_paths":{"auto":"C:\\\\Users\\\\…\\\\memory\\\\"}}`,
  // E：一段正文
  text: `{"type":"assistant","message":{"id":"msg_202612010929327f25554b688d4cf1","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"text","text":"好"}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"${SESSION}","uuid":"c3ece5e5-1111-4222-8333-444455556666","timestamp":"2026-12-01T01:29:33.946Z"}`,
  // E：思考块
  thinking: `{"type":"assistant","message":{"id":"msg_202612010929327f25554b688d4cf1","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"thinking","thinking":"…their previous message was \\"只回复一个字：好\\"…","signature":"cdc5f8be1b024051a2358360"}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"${SESSION}","uuid":"27fb3ac3-7777-4888-9999-000011112222","timestamp":"2026-12-01T01:30:00.000Z","thinking_duration_ms":15706,"thinking_display":"updates"}`,
  // D #1549：工具调用开始（Read，带绝对路径）
  toolUseRead: `{"type":"assistant","message":{"id":"msg_202612010922485c1d3829126a4826","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"tool_use","id":"call_48de606eb3a047abb56f8f6e","name":"Read","input":{"file_path":"${PROBE_DIR_JSON}\\\\sample.txt"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"f4e95b0b-aaaa-4bbb-8ccc-ddddeeeeffff","timestamp":"2026-12-01T01:23:06.078Z"}`,
  // D #1550：工具调用结束（content 是字符串）
  toolResultString: `{"type":"user","message":{"role":"user","content":[{"tool_use_id":"call_48de606eb3a047abb56f8f6e","type":"tool_result","content":"1\\talpha\\n2\\tbravo\\n3\\tcharlie\\n4\\tdelta\\n5\\t"}]},"parent_tool_use_id":null,"session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"29d76062-1234-4abc-8def-001122334455","timestamp":"2026-12-01T01:23:06.149Z","tool_use_result":{"type":"text","file":{"filePath":"${PROBE_DIR_JSON}\\\\sample.txt","content":"alpha\\nbravo\\ncharlie\\ndelta\\n","numLines":5,"startLine":1,"totalLines":5}},"tool_result_meta":[{"id":"call_48de606eb3a047abb56f8f6e","permission_decision":{"decision":"accept","source":"config","reason_type":"mode"}}]}`,
  // D #1551：工具调用开始（Write，被拒的那一个）
  toolUseWrite: `{"type":"assistant","message":{"id":"msg_202612010922485c1d3829126a4826","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"tool_use","id":"call_15dc3379556d4ebbb8bc9d5e","name":"Write","input":{"file_path":"${PROBE_DIR_JSON}\\\\out.txt","content":"done"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"0f0f0f0f-1234-4abc-8def-001122334455","timestamp":"2026-12-01T01:23:06.200Z"}`,
  // D #1552：被拒的那行
  permissionDenied: `{"type":"system","subtype":"permission_denied","tool_name":"Write","tool_use_id":"call_15dc3379556d4ebbb8bc9d5e","decision_reason_type":"mode","message":"Permission to use Write has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, …","uuid":"71b80567-1234-4abc-8def-001122334455","session_id":"88314dba-1234-4abc-8def-001122334455"}`,
  // D #1553：工具调用结束（出错的）
  toolResultDenied: `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"Permission to use Write has been denied because Claude Code is running in don't ask mode. …","is_error":true,"tool_use_id":"call_15dc3379556d4ebbb8bc9d5e"}]},"parent_tool_use_id":null,"session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"11111111-2222-4333-8444-555566667777","timestamp":"2026-12-01T01:23:06.210Z","tool_use_result":"Error: Permission to use Write has been denied …","tool_result_meta":[{"id":"call_15dc3379556d4ebbb8bc9d5e","non_execution_kind":"permission-rule","permission_decision":{"decision":"reject","source":"config","reason_type":"mode"}}]}`,
  // D #4243：Bash（命令的首行当摘要）
  toolUseBash: `{"type":"assistant","message":{"id":"msg_202612010922485c1d3829126a4826","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"tool_use","id":"call_a0244865b65d40959073fd50","name":"Bash","input":{"command":"wc -l sample.txt; printf 'done' > out.txt && wc -c out.txt","description":"Count lines in sample.txt and write \\"done\\" to out.txt"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"22222222-3333-4444-8555-666677778888","timestamp":"2026-12-01T01:23:40.000Z"}`,
  // D #4987：本轮结束，有被拒的动作
  resultDenied: `{"type":"result","duration_api_ms":59659,"stop_reason":"end_turn","session_id":"88314dba-1234-4abc-8def-001122334455","total_cost_usd":0.24187999999999998,"usage":{"input_tokens":100},"permission_denials":[{"tool_name":"Write","tool_use_id":"call_15dc3379556d4ebbb8bc9d5e","tool_input":{"file_path":"x","content":"done"}},{"tool_name":"Bash","tool_use_id":"call_a0244865b65d40959073fd50","tool_input":{"command":"ls"}}],"terminal_reason":"completed","is_error":false,"num_turns":4,"subtype":"success","api_error_status":null,"result":"两件事只完成了一件，如实汇报：…","result_index":0}`,
  // C / E：正常的 result
  resultOk: `{"duration_api_ms":6044,"stop_reason":"end_turn","session_id":"${SESSION}","total_cost_usd":0.06697100000000002,"usage":{"input_tokens":66,"cache_read_input_tokens":13824,"output_tokens":78},"permission_denials":[],"terminal_reason":"completed","is_error":false,"num_turns":1,"subtype":"success","api_error_status":null,"result":"好","ttft_ms":6155,"type":"result","duration_ms":6171,"uuid":"1751fe5a-9999-4aaa-8bbb-ccccddddeeee","result_index":1}`,
  // F：打断的回应、合成的 user 文本行、被打断的 result
  interruptResponse: `{"type":"control_response","response":{"subtype":"success","request_id":"nexus-interrupt-00000000-0000-4000-8000-000000000000","response":{"still_queued":[]}}}`,
  interruptedUser: `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]},"parent_tool_use_id":null,"session_id":"17708a32-bbff-4d98-a700-a64c3ce6b76f","uuid":"cb606693-0000-4000-8000-000000000000","timestamp":"2026-12-01T01:40:00.000Z"}`,
  resultAborted: `{"type":"result","duration_ms":6004,"duration_api_ms":0,"stop_reason":null,"session_id":"17708a32-bbff-4d98-a700-a64c3ce6b76f","total_cost_usd":0,"usage":{"input_tokens":0,"output_tokens":0},"permission_denials":[],"terminal_reason":"aborted_streaming","is_error":true,"num_turns":2,"subtype":"error_during_execution","errors":["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],"queued_turn_count":0,"result_index":0,"uuid":"93e809e4-0000-4000-8000-000000000000"}`,
  // H：认证不通的合成 assistant 行和 result
  syntheticAssistant: `{"type":"assistant","message":{"diagnostics":null,"id":"a2f49d65-b6dd-40e2-aaea-21b13b2c0b77","container":null,"model":"<synthetic>","role":"assistant","stop_details":null,"stop_reason":"stop_sequence","stop_sequence":"","type":"message","content":[{"type":"text","text":"Not logged in · Please run /login"}],"context_management":null},"parent_tool_use_id":null,"session_id":"a13103de-0000-4000-8000-000000000000","uuid":"ce8eb08b-0000-4000-8000-000000000000","timestamp":"2026-12-01T01:50:00.000Z","error":"authentication_failed","is_api_error_message":true}`,
  resultAuth: `{"duration_api_ms":0,"stop_reason":"stop_sequence","session_id":"a13103de-0000-4000-8000-000000000000","total_cost_usd":0,"permission_denials":[],"terminal_reason":"api_error","is_error":true,"num_turns":1,"subtype":"success","api_error_status":null,"result":"Not logged in · Please run /login","type":"result","duration_ms":170,"result_index":0}`,
  // G：续接的编号找不到（标准输出只有这一行，没有 init）
  resultNoConversation: `{"type":"result","subtype":"error_during_execution","duration_ms":0,"duration_api_ms":0,"is_error":true,"num_turns":0,"stop_reason":null,"session_id":"f312c307-b982-45d9-b571-19c79467fbaf","total_cost_usd":0,"permission_denials":[],"uuid":"55b768b1-0000-4000-8000-000000000000","errors":["No conversation found with session ID: f312c307-b982-45d9-b571-19c79467fbaf"],"result_index":0}`,
  // D：几千行里的两种
  thinkingTokens: `{"type":"system","subtype":"thinking_tokens","session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"33333333-4444-4555-8666-777788889999","count":12}`,
  status: `{"type":"system","subtype":"status","subtype2":"thinking","session_id":"88314dba-1234-4abc-8def-001122334455","uuid":"44444444-5555-4666-8777-888899990000"}`,
  // N：不认识的 type（逐字流，本适配器没开）
  streamEvent: `{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","model":"glm-5.4","content":[]}},"parent_tool_use_id":null,"ttft_ms":10141}`,
  // M #78：工具调用结束（content 是块数组）
  toolResultBlocks: `{"type":"user","message":{"role":"user","content":[{"tool_use_id":"call_ea0bbb6d78a343dab6fe9fed","type":"tool_result","content":[{"type":"text","text":"{\\"ok\\":true,\\"accepted\\":{\\"status\\":\\"done\\",\\"report\\":\\"探测完成\\"}}"}]}]},"tool_use_result":[{"type":"text","text":"{…}"}],"session_id":"17708a32-bbff-4d98-a700-a64c3ce6b76f"}`,
} as const;

/** 把一份样本逐行喂给一个解析器，回全部事件。 */
function run(lines: readonly string[], context: ParserContext = {}): AgentEvent[] {
  const parser = createClaudeParser(context);
  const events: AgentEvent[] = [];
  for (const line of lines) events.push(...parser(line));
  return events;
}

describe("录好的样本翻成期望的事件序列（A-27；样本是设计 04b「实测记录」的原文）", () => {
  it("握手：initialize 的成功回应翻成 ready；打断的回应不理", () => {
    const parser = createClaudeParser();
    const handshake = JSON.parse(claudeCodeAdapter.handshake()[0] ?? "{}") as {
      request_id: string;
    };
    expect(handshake.request_id.startsWith("nexus-init-")).toBe(true);
    const response = `{"type":"control_response","response":{"subtype":"success","request_id":"${handshake.request_id}","response":{"commands":[],"models":[],"account":{},"pid":1234,"claude_code_version":"2.1.318","current_permission_mode":"default"}}}`;
    expect(parser(response)).toEqual([{ type: "ready" }]);
    // 别的请求的回应（打断）不是就绪。
    expect(parser(LINES.interruptResponse)).toEqual([]);
  });

  it("开始处理：system/init 翻成 turn_start；init 里的几样进日志、路径不进", () => {
    const logged: Array<Record<string, unknown>> = [];
    const parser = createClaudeParser({
      log: (info) => logged.push(info),
    });
    expect(parser(LINES.init)).toEqual([{ type: "turn_start" }]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      sessionId: SESSION,
      model: "glm-5.4[1m]",
      permissionMode: "default",
      claudeCodeVersion: "2.1.318",
    });
    expect(JSON.stringify(logged)).not.toContain(PROBE_DIR.split("\\").join("\\\\"));
    expect(JSON.stringify(logged)).not.toContain("probe");
    // 每轮再发一次 init：同一个进程只记一次日志，照样翻 turn_start。
    expect(parser(LINES.init)).toEqual([{ type: "turn_start" }]);
    expect(logged).toHaveLength(1);
  });

  it("一段话、思考：text 和 thinking 块原样（A-34），signature 不存", () => {
    expect(run([LINES.init, LINES.thinking, LINES.text])).toEqual([
      { type: "turn_start" },
      { type: "thinking", text: '…their previous message was "只回复一个字：好"…' },
      { type: "text", text: "好" },
    ]);
  });

  it("工具调用开始与结束：Read 的摘要是工作目录下的相对路径；结果的字符串原样", () => {
    expect(
      run([LINES.init, LINES.toolUseRead, LINES.toolResultString], { cwd: PROBE_DIR }),
    ).toEqual([
      { type: "turn_start" },
      {
        type: "tool_call",
        tool: "Read",
        callId: "call_48de606eb3a047abb56f8f6e",
        text: "sample.txt",
      },
      {
        type: "tool_result",
        callId: "call_48de606eb3a047abb56f8f6e",
        text: "1\talpha\n2\tbravo\n3\tcharlie\n4\tdelta\n5\t",
      },
    ]);
  });

  it("不知道工作目录时摘要给原路径", () => {
    expect(run([LINES.toolUseRead])).toEqual([
      { type: "turn_start" },
      {
        type: "tool_call",
        tool: "Read",
        callId: "call_48de606eb3a047abb56f8f6e",
        text: `${PROBE_DIR}\\sample.txt`,
      },
    ]);
  });

  it("工具结果的块数组：取其中 text 块拼起来（MCP 工具那一回）", () => {
    expect(run([LINES.toolResultBlocks])).toEqual([
      { type: "turn_start" },
      {
        type: "tool_result",
        callId: "call_ea0bbb6d78a343dab6fe9fed",
        text: '{"ok":true,"accepted":{"status":"done","report":"探测完成"}}',
      },
    ]);
  });

  it("被拒的那行不单独翻；紧跟的工具结果照常；本轮结束时说有几个动作被拒", () => {
    const events = run(
      [
        LINES.init,
        LINES.toolUseWrite,
        LINES.permissionDenied,
        LINES.toolResultDenied,
        LINES.toolUseBash,
        LINES.text,
        LINES.resultDenied,
      ],
      { cwd: PROBE_DIR },
    );
    expect(events).toEqual([
      { type: "turn_start" },
      {
        type: "tool_call",
        tool: "Write",
        callId: "call_15dc3379556d4ebbb8bc9d5e",
        text: "out.txt",
      },
      {
        type: "tool_result",
        callId: "call_15dc3379556d4ebbb8bc9d5e",
        text: "Permission to use Write has been denied because Claude Code is running in don't ask mode. …",
      },
      {
        type: "tool_call",
        tool: "Bash",
        callId: "call_a0244865b65d40959073fd50",
        text: "wc -l sample.txt; printf 'done' > out.txt && wc -c out.txt",
      },
      { type: "text", text: "好" },
      { type: "notice", text: "有 2 个动作因权限被拒。" },
      { type: "turn_end" },
    ]);
  });

  it("打断：回应不理、合成的 user 文本行丢掉、被打断的 result 只翻 turn_end（不另记报错）", () => {
    expect(
      run([LINES.init, LINES.interruptResponse, LINES.interruptedUser, LINES.resultAborted]),
    ).toEqual([{ type: "turn_start" }, { type: "turn_end" }]);
  });

  it("认证不通：合成的 assistant 行不翻；result 的 is_error 记一条「代理报错」（不看 subtype）", () => {
    expect(run([LINES.init, LINES.syntheticAssistant, LINES.resultAuth])).toEqual([
      { type: "turn_start" },
      { type: "notice", text: "代理报错：Not logged in · Please run /login", error: true },
      { type: "turn_end" },
    ]);
  });

  it("续接的编号找不到：那一行结果翻成 resume_failed", () => {
    expect(run([LINES.resultNoConversation])).toEqual([{ type: "resume_failed" }]);
  });

  it("正常的 result 只翻 turn_end", () => {
    expect(run([LINES.init, LINES.text, LINES.resultOk])).toEqual([
      { type: "turn_start" },
      { type: "text", text: "好" },
      { type: "turn_end" },
    ]);
  });

  it("几千行 thinking_tokens、status、不认识的 type：一行事件都不产；不认识的只在日志里记一次", () => {
    const logged: string[] = [];
    const parser = createClaudeParser({ log: (_info, message) => logged.push(message) });
    let produced = 0;
    for (let i = 0; i < 4_973; i += 1) produced += parser(LINES.thinkingTokens).length;
    produced += parser(LINES.status).length;
    for (let i = 0; i < 3; i += 1) produced += parser(LINES.streamEvent).length;
    produced += parser(
      LINES.status.replace('"subtype":"status"', '"subtype":"compact_boundary"'),
    ).length;
    expect(produced).toBe(0);
    // stream_event 一种、不认识的 subtype 一种：各记一次。
    expect(logged).toHaveLength(2);
  });

  it("不是 JSON 的一行、不是对象的 JSON：不理", () => {
    const parser = createClaudeParser();
    expect(parser("Warning: something")).toEqual([]);
    expect(parser("null")).toEqual([]);
    expect(parser("[1,2]")).toEqual([]);
  });

  it("保险：工作态为假时收到属于一轮的输出行，先翻一个 turn_start", () => {
    expect(run([LINES.text])).toEqual([{ type: "turn_start" }, { type: "text", text: "好" }]);
    expect(run([LINES.toolResultString])).toEqual([
      { type: "turn_start" },
      {
        type: "tool_result",
        callId: "call_48de606eb3a047abb56f8f6e",
        text: "1\talpha\n2\tbravo\n3\tcharlie\n4\tdelta\n5\t",
      },
    ]);
    // 一轮结束后再来的，是新的一轮。
    expect(run([LINES.init, LINES.resultOk, LINES.text])).toEqual([
      { type: "turn_start" },
      { type: "turn_end" },
      { type: "turn_start" },
      { type: "text", text: "好" },
    ]);
  });

  it("接口在重试：一条系统条目说第几次、什么类别", () => {
    const parser = createClaudeParser();
    expect(
      parser(
        '{"type":"system","subtype":"api_retry","attempt":3,"error":"rate_limit_error: 529","uuid":"x"}',
      ),
    ).toEqual([{ type: "notice", text: "模型接口在重试（第 3 次：rate_limit_error: 529）" }]);
    expect(
      parser(
        '{"type":"system","subtype":"api_retry","attempt":4,"error":{"type":"overloaded_error"}}',
      ),
    ).toEqual([{ type: "notice", text: "模型接口在重试（第 4 次：overloaded_error）" }]);
  });

  it("子代理的输出照常翻（parent_tool_use_id 不是空）", () => {
    const subagent = LINES.text.replace(
      '"parent_tool_use_id":null',
      '"parent_tool_use_id":"call_parent"',
    );
    expect(run([LINES.init, subagent])).toEqual([
      { type: "turn_start" },
      { type: "text", text: "好" },
    ]);
  });
});
