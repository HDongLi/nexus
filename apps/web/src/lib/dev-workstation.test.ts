import { describe, expect, it } from "vitest";
import { parseDevWorkbenchSearch, resolveDevChannel } from "./dev-workbench.ts";
import {
  TASK_NAME_PATTERN,
  buildWorkstationCards,
  deriveSandboxDraftFromTopic,
  sanitizeTaskShortName,
} from "./dev-workstation.ts";
import type { QueueTask } from "./queue.ts";
import type { Receipt } from "./receipt-inbox.ts";
import type { Sandbox, Session } from "./sessions.ts";

const PROJ = "11111111-1111-4111-8111-111111111111";
const SESS_MAIN = "22222222-2222-4222-8222-222222222222";
const SESS_CHAT = "33333333-3333-4333-8333-333333333333";
const SESS_SB1 = "44444444-4444-4444-8444-444444444444";
const SESS_SB2 = "55555555-5555-4555-8555-555555555555";
const SB_1 = "66666666-6666-4666-8666-666666666666";
const SB_2 = "77777777-7777-4777-8777-777777777777";
const SB_MERGED = "88888888-8888-4888-8888-888888888888";

function makeSession(patch: Partial<Session> & { id: string }): Session {
  return {
    projectId: PROJ,
    kind: "sandbox",
    name: "task-1",
    assistant: "openhands",
    sandboxId: SB_1,
    status: "stopped",
    working: false,
    createdById: PROJ,
    createdAt: "2026-12-10T01:00:00Z",
    lastActivityAt: "2026-12-10T01:00:00Z",
    lastSeq: 0,
    lastExit: null,
    archivedAt: "",
    ...patch,
  };
}

function makeSandbox(patch: Partial<Sandbox> & { id: string; sessionId: string }): Sandbox {
  return {
    projectId: PROJ,
    task: "export-plan",
    branch: "nexus-task/export-plan",
    state: "idle",
    ahead: 0,
    behind: 0,
    dirty: false,
    baseCommit: "abcdef12",
    mergeCommit: null,
    createdById: PROJ,
    createdAt: "2026-12-10T01:00:00Z",
    mergedAt: null,
    lastConflictAt: null,
    sourceSessionId: null,
    ...patch,
  };
}

function makeTask(patch: Partial<QueueTask> & { id: string }): QueueTask {
  return {
    projectId: PROJ,
    text: "实现导出",
    priority: "normal",
    status: "queued",
    source: "api",
    dedupeKey: "",
    sandboxId: "",
    attempt: 1,
    mergeCommit: "",
    reason: "",
    createdById: PROJ,
    pinnedAt: null,
    createdAt: "2026-12-10T01:00:00Z",
    dispatchedAt: null,
    finishedAt: null,
    waitingReceiptSeq: null,
    sourceSessionId: null,
    ...patch,
  };
}

function makeReceipt(patch: Partial<Receipt> & { seq: number }): Receipt {
  return {
    sessionId: SESS_SB1,
    projectId: PROJ,
    sandboxId: SB_1,
    audience: "user",
    status: "done",
    report: "已完成改动",
    asks: [],
    emits: [],
    text: null,
    at: "2026-12-10T01:05:00Z",
    ...patch,
  };
}

describe("parseDevWorkbenchSearch 与 resolveDevChannel（设计 1B §1.2）", () => {
  it("解析四键查询参数并忽略非法 channel 与空值", () => {
    expect(
      parseDevWorkbenchSearch({
        project: PROJ,
        channel: "build",
        session: SESS_CHAT,
        sandbox: SB_1,
      }),
    ).toEqual({ project: PROJ, channel: "build", session: SESS_CHAT, sandbox: SB_1 });
    expect(parseDevWorkbenchSearch({ channel: "unknown", session: "", sandbox: 42 })).toEqual({});
  });

  it("显式 channel 优先；仅带 sandbox 时自动落入 build，其余缺省 ask", () => {
    expect(resolveDevChannel({})).toBe("ask");
    expect(resolveDevChannel({ project: PROJ, session: SESS_CHAT })).toBe("ask");
    expect(resolveDevChannel({ project: PROJ, sandbox: SB_1 })).toBe("build");
    expect(resolveDevChannel({ channel: "ask", sandbox: SB_1 })).toBe("ask");
  });
});

describe("sanitizeTaskShortName 与 deriveSandboxDraftFromTopic（设计 1B §3.2）", () => {
  const fixedNow = new Date(2026, 11, 10, 14, 35);

  it("保持合规短名不变，清洗非法字符并在全非 ASCII 或空名时回退时间戳短名", () => {
    expect(sanitizeTaskShortName("export-plan_1", fixedNow)).toBe("export-plan_1");
    expect(sanitizeTaskShortName("feat/export plan!", fixedNow)).toBe("feat-export-plan");
    expect(sanitizeTaskShortName("中文主题", fixedNow)).toBe("task-1210-1435");
    expect(sanitizeTaskShortName("", fixedNow)).toBe("task-1210-1435");
    expect(TASK_NAME_PATTERN.test(sanitizeTaskShortName("", fixedNow))).toBe(true);
  });

  it("从命名主题或主会话智能预填短名、双端讨论摘要与 sourceSessionId", () => {
    const chatDraft = deriveSandboxDraftFromTopic({
      session: { id: SESS_CHAT, kind: "chat", name: "export-plan" },
      entries: [
        { kind: "user", text: "我要把报表支持 CSV 导出" },
        { kind: "thinking", text: "内部思考不进摘要" },
        { kind: "assistant", text: "建议在 export.ts 增加流式写出并补单测" },
      ],
      now: fixedNow,
    });
    expect(chatDraft.task).toBe("export-plan");
    expect(chatDraft.sourceSessionId).toBe(SESS_CHAT);
    expect(chatDraft.prompt).toContain("export-plan");
    expect(chatDraft.prompt).toContain("我要把报表支持 CSV 导出");
    expect(chatDraft.prompt).toContain("建议在 export.ts 增加流式写出并补单测");
    expect(chatDraft.prompt).not.toContain("内部思考不进摘要");

    const mainDraft = deriveSandboxDraftFromTopic({
      session: { id: SESS_MAIN, kind: "main", name: "" },
      entries: [],
      now: fixedNow,
    });
    expect(mainDraft.task).toBe("task-1210-1435");
    expect(mainDraft.sourceSessionId).toBe(SESS_MAIN);
    expect(mainDraft.prompt).toContain("主会话");
  });
});

describe("buildWorkstationCards 四阶段去重投影（设计 1B §4.1）", () => {
  const sessions: Session[] = [
    makeSession({ id: SESS_MAIN, kind: "main", name: "", sandboxId: "" }),
    makeSession({ id: SESS_CHAT, kind: "chat", name: "export-plan", sandboxId: "" }),
    makeSession({ id: SESS_SB1, kind: "sandbox", name: "task-aaa", sandboxId: SB_1 }),
    makeSession({
      id: SESS_SB2,
      kind: "sandbox",
      name: "manual-box",
      sandboxId: SB_2,
      status: "running",
      working: true,
    }),
  ];

  it("同一 sandboxId 的队列任务与在役沙盒去重合并为单张工位卡，并按 受阻→待合入→施工中→排队 排序", () => {
    const tasks: QueueTask[] = [
      makeTask({ id: "t-queued", status: "queued", sourceSessionId: SESS_MAIN }),
      makeTask({
        id: "t-waiting",
        status: "waiting",
        sandboxId: SB_1,
        waitingReceiptSeq: 10,
        sourceSessionId: SESS_CHAT,
      }),
    ];
    const sandboxes: Sandbox[] = [
      makeSandbox({ id: SB_1, sessionId: SESS_SB1, task: "task-aaa", state: "dirty" }),
      makeSandbox({
        id: SB_2,
        sessionId: SESS_SB2,
        task: "manual-box",
        state: "idle",
        sourceSessionId: SESS_CHAT,
      }),
      makeSandbox({
        id: SB_MERGED,
        sessionId: "99999999-9999-4999-8999-999999999999",
        task: "done-box",
        state: "merged",
        mergedAt: "2026-12-10T02:00:00Z",
      }),
    ];
    const blockedReceipt = makeReceipt({
      seq: 10,
      status: "blocked",
      report: "需要确认格式",
      asks: [{ title: "分隔符", options: ["逗号", "制表符"], key: "sep" }],
    });
    const newerStaleReceipt = makeReceipt({ seq: 11, status: "done", report: "别条回执" });

    const { activeCards, mergedCards } = buildWorkstationCards({
      tasks,
      sandboxes,
      sessions,
      receipts: [{ receipt: newerStaleReceipt, unread: false }],
      rulingReceipts: new Map([[10, blockedReceipt]]),
    });

    expect(activeCards.map((c) => c.stage)).toEqual(["blocked", "building", "queued"]);
    expect(activeCards[0]?.sandbox?.id).toBe(SB_1);
    expect(activeCards[0]?.task?.id).toBe("t-waiting");
    expect(activeCards[0]?.receipt?.seq).toBe(10);
    expect(activeCards[0]?.stageTone).toBe("warn");
    expect(activeCards[0]?.sourceSessionLabel).toBe("export-plan");

    expect(activeCards[1]?.sandbox?.id).toBe(SB_2);
    expect(activeCards[1]?.stageTone).toBe("ok");
    expect(activeCards[1]?.sourceSessionLabel).toBe("export-plan");

    expect(activeCards[2]?.task?.id).toBe("t-queued");
    expect(activeCards[2]?.sourceSessionLabel).toBe("主会话");

    expect(mergedCards).toHaveLength(1);
    expect(mergedCards[0]?.sandbox?.id).toBe(SB_MERGED);
  });

  it("完工回执或 ready 沙盒归入 完工待合入(ok)，冲突或 failed 回执归入 受阻待确认(fail)", () => {
    const readyBox = makeSandbox({ id: SB_1, sessionId: SESS_SB1, state: "ready", ahead: 1 });
    const conflictBox = makeSandbox({ id: SB_2, sessionId: SESS_SB2, state: "conflict", ahead: 1 });
    const doneReceipt = makeReceipt({ seq: 20, sandboxId: SB_1, status: "done" });

    const { activeCards } = buildWorkstationCards({
      tasks: [],
      sandboxes: [readyBox, conflictBox],
      sessions: [makeSession({ id: SESS_SB1, working: false })],
      receipts: [{ receipt: doneReceipt, unread: true }],
    });

    expect(activeCards.map((c) => [c.sandbox?.id, c.stage, c.stageTone])).toEqual([
      [SB_2, "blocked", "fail"],
      [SB_1, "ready_to_merge", "ok"],
    ]);
    expect(activeCards[1]?.receiptUnread).toBe(true);
  });
});
