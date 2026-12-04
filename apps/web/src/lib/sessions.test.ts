import { describe, expect, it } from "vitest";
import type { Entry, ProjectState, Sandbox, Session } from "./sessions.ts";
import {
  aheadBehindLine,
  activeSandboxes,
  canArchiveSession,
  formatSize,
  mergeEntries,
  messageTooLong,
  nextSelection,
  overviewCounts,
  overviewDot,
  preselectFrom,
  quotaLine,
  redactedCount,
  sandboxStateInfo,
  sessionSearch,
  sessionStatusInfo,
  sessionTitle,
  sortSessions,
  withoutSession,
} from "./sessions.ts";

const session = (patch: Partial<Session> = {}): Session => ({
  id: "5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  projectId: "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
  kind: "main",
  name: "",
  assistant: "fake",
  sandboxId: "",
  status: "stopped",
  working: false,
  createdById: null,
  createdAt: "2026-11-29T10:00:00Z",
  lastActivityAt: "2026-11-29T10:00:00Z",
  lastSeq: 0,
  lastExit: null,
  // 第十四个键（2026-12-01 T-0065）：空串是没收起。页面不读它——清单接口只回没收起的（A-76），
  // 在不在清单里看的是清单本身（T-0066 定下）。
  archivedAt: "",
  ...patch,
});

const entry = (seq: number, text = `第 ${seq} 条`): Entry => ({
  seq,
  kind: "assistant",
  text,
  tool: "",
  callId: "",
  senderId: null,
  attachments: [],
  at: "2026-11-29T10:00:00Z",
  truncated: false,
});

describe("会话标题与排序（设计 04「页面」：主会话置顶）", () => {
  it("主会话叫主会话，聊天位和沙盒会话用名字", () => {
    expect(sessionTitle({ kind: "main", name: "" })).toBe("主会话");
    expect(sessionTitle({ kind: "chat", name: "问设计" })).toBe("问设计");
    expect(sessionTitle({ kind: "sandbox", name: "fix-login" })).toBe("fix-login");
  });

  it("聊天位的名字是空串时给「聊天位」，不出现空行", () => {
    expect(sessionTitle({ kind: "chat", name: "" })).toBe("聊天位");
    expect(sessionTitle({ kind: "sandbox", name: "" })).toBe("沙盒会话");
  });

  it("排序：主会话最前，聊天位跟着，沙盒会话殿后，组内按创建先后", () => {
    const list = sortSessions([
      session({ id: "5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b", kind: "sandbox", name: "task-b" }),
      session({ id: "2a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", kind: "chat", name: "后建的" }),
      session({ id: "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", kind: "main" }),
      session({
        id: "4a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
        kind: "chat",
        name: "先建的",
        createdAt: "2026-11-29T09:00:00Z",
      }),
    ]);
    expect(list.map((row) => row.kind)).toEqual(["main", "chat", "chat", "sandbox"]);
    expect(list[1]?.name).toBe("先建的");
  });
});

describe("状态与总览的点（灰没起、绿空闲、黄在干活）", () => {
  it("running 分空闲与在干活，starting 是拉起中，stopped 是没起", () => {
    expect(sessionStatusInfo({ status: "running", working: false })).toEqual({
      tone: "ok",
      label: "空闲",
    });
    expect(sessionStatusInfo({ status: "running", working: true })).toEqual({
      tone: "warn",
      label: "在干活",
    });
    expect(sessionStatusInfo({ status: "starting", working: false }).label).toBe("拉起中");
    expect(sessionStatusInfo({ status: "stopped", working: false })).toEqual({
      tone: "neutral",
      label: "没起",
    });
  });

  it("总览的点：主会话还没建出来就是灰的「没起」", () => {
    expect(overviewDot({ session: null })).toEqual({ tone: "neutral", label: "没起" });
    expect(overviewDot({ session: session({ status: "running", working: true }) })).toEqual({
      tone: "warn",
      label: "在干活",
    });
  });

  it("总览的计数文案：按库内口径报数，冲突只说「有冲突记录」的口径留给徽章", () => {
    const state = {
      projectId: "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      session: null,
      activeSandboxes: 2,
      conflictSandboxes: 1,
      runningChats: 3,
    } as ProjectState;
    expect(overviewCounts(state)).toBe("在役沙盒 2 · 在跑聊天位 3");
  });
});

describe("轨迹条目的合成（流与补历史去重）", () => {
  it("按序号去重并升序：同一条到两次只画一次", () => {
    const merged = mergeEntries([entry(1), entry(3)], [entry(3), entry(2), entry(1)]);
    expect(merged.map((row) => row.seq)).toEqual([1, 2, 3]);
  });

  it("空清单进来原样出去", () => {
    expect(mergeEntries([], [])).toEqual([]);
    expect(mergeEntries([entry(1)], [])).toHaveLength(1);
  });
});

describe("脱敏与附件的给人看的写法", () => {
  it("「已自动脱敏 N 项」的 N 是各类次数之和", () => {
    expect(
      redactedCount([
        { type: "github-token", count: 2 },
        { type: "jwt", count: 3 },
      ]),
    ).toBe(5);
    expect(redactedCount([])).toBe(0);
  });

  it("附件大小：字节、KB、MB、GB 四档（GB 一档 2026-12-04 T-0090 审查 D-05 补）", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1024)).toBe("1.0 KB");
    expect(formatSize(20 * 1024)).toBe("20 KB");
    expect(formatSize(3 * 1024 * 1024 + 100 * 1024)).toBe("3.1 MB");
    // GB 一档：1 GiB 整是一档，照 MB 一档带一位小数；过档照 1024 进位，不是 1000。
    const MIB = 1024 * 1024;
    const GIB = 1024 * MIB;
    expect(formatSize(GIB)).toBe("1.0 GB");
    expect(formatSize(1.5 * GIB)).toBe("1.5 GB");
    expect(formatSize(3 * GIB)).toBe("3.0 GB");
    expect(formatSize(1024 * GIB)).toBe("1024.0 GB");
    // 跨档边界：判档看原始字节数、显示再四舍五入——是这一支原有的规矩（10239 字节显示「10.0 KB」、1 MiB 前一个字节显示「1024 KB」），GB 一档照此。
    expect(formatSize(MIB - 1)).toBe("1024 KB");
    expect(formatSize(MIB)).toBe("1.0 MB");
    expect(formatSize(GIB - 1)).toBe("1024.0 MB");
  });
});

describe("沙盒的九态与配额（A-48 的词面）", () => {
  it.each([
    ["ready", "ok", "可合入"],
    ["resolved", "ok", "冲突已解"],
    ["conflict", "fail", "冲突"],
    ["missing", "fail", "目录不在"],
    ["dirty", "warn", "有未提交改动"],
    ["merged", "neutral", "已合入"],
    ["discarded", "neutral", "已废弃"],
    ["unknown", "neutral", "状态不明"],
    ["idle", "neutral", "空闲"],
  ] as const)("%s 显示成「%s」", (state, tone, label) => {
    expect(sandboxStateInfo(state)).toEqual({ tone, label });
  });

  it("在役的沙盒不含已合入的；清单接口本就不回已废弃的（routes-sandbox 的口径）", () => {
    const box = (id: string, state: Sandbox["state"]): Sandbox => ({
      id,
      projectId: "1a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      task: `task-${id}`,
      branch: `nexus-task/task-${id}`,
      sessionId: "2a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
      state,
      ahead: 1,
      behind: 0,
      dirty: false,
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      mergeCommit: null,
      createdById: null,
      createdAt: "2026-11-29T10:00:00Z",
      mergedAt: null,
      lastConflictAt: null,
    });
    const list = [
      box("3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", "ready"),
      box("4a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", "merged"),
    ];
    expect(activeSandboxes(list).map((row) => row.id)).toEqual([
      "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
    ]);
  });

  it("配额与领先落后的文案", () => {
    expect(quotaLine(2, 1)).toBe("在役 1 · 配额 2");
    expect(aheadBehindLine({ ahead: 3, behind: 1 })).toBe("领先 3 · 落后 1");
    // 算不出来是空（规格 A-01 的表）：页面不说谎，给问号。
    expect(aheadBehindLine({ ahead: null, behind: null })).toBe("领先 ? · 落后 ?");
  });
});

describe("收起会话（A-75 到 A-79，2026-12-01 T-0066）：哪一段能删、删了之后选中谁", () => {
  const main = session({ id: "3a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d", kind: "main" });
  const chat = session({
    id: "4a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
    kind: "chat",
    name: "问设计",
  });
  const sandbox = session({
    id: "2a2b3c4d-5e6f-4a5b-8c9d-0e1f2a3b4c5d",
    kind: "sandbox",
    name: "fix-login",
  });

  it.each([
    ["chat", true, "聊天位可以从清单里删掉"],
    ["main", false, "主会话每个工程恰有一个，不收起（A-75）"],
    ["sandbox", false, "沙盒会话跟着沙盒走，废弃沙盒时才连带收起（A-77）"],
  ] as const)("%s：头部给不给「删除」（%s）——%s", (kind, shown, _why) => {
    expect(canArchiveSession({ kind })).toBe(shown);
  });

  it.each([
    ["删除成了：清单里没有它了，选中的正是它", [main, sandbox], chat.id, main.id],
    ["删除没成：它还在清单里，选中不动", [main, chat, sandbox], chat.id, chat.id],
    ["删的不是选中的那段：选中不动", [main, chat, sandbox], sandbox.id, sandbox.id],
    ["沙盒废弃收场：它的会话出列，选中的正是它", [main, chat], sandbox.id, main.id],
    ["没有主会话就落到第一段", [chat, sandbox], main.id, chat.id],
    ["清单空了：不动", [], chat.id, null],
    ["刚进页面还没选中：主会话", [main, chat], null, main.id],
  ] as const)("%s", (_name, list, selected, expected) => {
    expect(nextSelection(list, selected)).toBe(expected);
  });

  it("清单去掉一段：只去那一段；不在清单里的编号不动它；原清单不改", () => {
    const list = { sessions: [main, chat, sandbox] };
    expect(withoutSession(list, chat.id).sessions.map((row) => row.id)).toEqual([
      main.id,
      sandbox.id,
    ]);
    expect(withoutSession(list, "5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b")).toEqual(list);
    expect(list.sessions).toHaveLength(3);
  });
});

describe("会话页地址栏的 session 参数（设计 05「入口」：队列页的「去会话里回话」带着它来）", () => {
  const id = "5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

  it("只认字符串；没给、别的形状都当没给", () => {
    expect(sessionSearch({ session: id })).toEqual({ session: id });
    expect(sessionSearch({})).toEqual({});
    expect(sessionSearch({ session: 42 })).toEqual({});
    expect(sessionSearch({ session: null, next: "/x" })).toEqual({});
  });

  it("点名的那段要是编号的形状才预选；不是的就当没点名（交给默认的主会话）", () => {
    expect(preselectFrom({ session: id })).toBe(id);
    expect(preselectFrom({ session: "main" })).toBeNull();
    expect(preselectFrom({ session: "" })).toBeNull();
    expect(preselectFrom({})).toBeNull();
  });
});

describe("消息长度（A-29 的初值，页面先挡一遍）", () => {
  it("两万个码点以内放行，四字节字符按一个码点数", () => {
    expect(messageTooLong("短消息")).toBe(false);
    expect(messageTooLong("🛰".repeat(20_000))).toBe(false);
    expect(messageTooLong("研".repeat(20_001))).toBe(true);
  });
});
