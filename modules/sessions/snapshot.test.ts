import { describe, expect, it } from "vitest";
import type { EntryRow, ReceiptRow, SandboxRow, SessionRow, SessionsRepo } from "./repo.ts";
import { sandboxSnapshot, sessionReceipts } from "./snapshot.ts";
import type { SessionsContext } from "./shared.ts";

/**
 * 队列要的两条只读查询的形状（2026-11-29 第 5 片加盖；规格 Q-51、设计 05 第 6 条）。表驱动、不碰数据库：
 * 仓储换成假的，钉的是「读哪几样、怎么拼」。真库上的形状在 apps/api 的集成测试里再钉一遍。
 */

const SANDBOX = "00000000-0000-4000-8000-0000000000a1";
const SESSION = "00000000-0000-4000-8000-0000000000b2";
const PROJECT = "00000000-0000-4000-8000-0000000000c3";
const ALICE = "00000000-0000-4000-8000-0000000000d4";
const at = new Date("2026-11-29T00:00:00.000Z");

const sandboxRow: SandboxRow = {
  id: SANDBOX,
  projectId: PROJECT,
  task: "task-abc",
  branch: "nexus-task/task-abc",
  sessionId: SESSION,
  baseCommit: "base",
  mergeCommit: null,
  createdById: null,
  createdAt: at,
  mergedAt: null,
  discardedAt: null,
  lastConflictAt: null,
  mergedById: null,
};

function sessionRow(patch: Partial<SessionRow> = {}): SessionRow {
  return {
    id: SESSION,
    projectId: PROJECT,
    kind: "sandbox",
    name: "task-abc",
    assistant: "fake",
    sandboxId: SANDBOX,
    status: "running",
    working: false,
    createdById: null,
    contextId: "ctx",
    createdAt: at,
    lastActivityAt: at,
    lastSeq: 0,
    lastExitAt: null,
    lastExitCode: null,
    lastExitReason: null,
    archivedAt: null,
    ...patch,
  };
}

function humanEntry(seq: number, senderId: string | null = ALICE): EntryRow {
  return {
    sessionId: SESSION,
    seq,
    kind: "user",
    text: "修一下登录",
    tool: "",
    callId: "",
    senderId,
    attachments: [],
    at,
    truncated: false,
    delivered: true,
  };
}

const receipt = (seq: number): ReceiptRow => ({
  seq,
  sessionId: SESSION,
  projectId: PROJECT,
  sandboxId: SANDBOX,
  audience: "user",
  status: "done",
  report: "做完",
  asks: [],
  emits: [],
  text: null,
  at,
});

type Read = Partial<
  Pick<
    SessionsRepo,
    | "findSandboxById"
    | "findSessionById"
    | "lastHumanEntry"
    | "lastAgentEntrySeq"
    | "lastReceiptSeqOfSession"
  >
> & { receiptsAfter?: SessionsRepo["receiptsAfter"] };

type ReceiptsAfter = SessionsRepo["receiptsAfter"];

/** 假仓储：缺省「什么都没有」，按用例覆盖几个读；receiptsAfter 先记下收到的参数，再交给用例给的实现。 */
function fake(read: Read = {}) {
  const receiptCalls: Array<{ after: number; limit: number; filters: unknown }> = [];
  const repo = {
    findSandboxById: async () => undefined,
    findSessionById: async () => undefined,
    lastHumanEntry: async () => undefined,
    lastAgentEntrySeq: async () => 0,
    lastReceiptSeqOfSession: async () => 0,
    ...read,
    receiptsAfter: async (...args: Parameters<ReceiptsAfter>) => {
      const [, after, limit, filters] = args;
      receiptCalls.push({ after, limit, filters });
      return read.receiptsAfter === undefined ? [] : read.receiptsAfter(...args);
    },
  };
  const ctx = { deps: { db: {}, repo } } as unknown as SessionsContext;
  return { ctx, receiptCalls };
}

describe("sandboxSnapshot 的形状（设计 05 第 6 条）", () => {
  it("表驱动：有/无会话、有/无回执、有/无人话与代理条目", async () => {
    const cases: Array<{
      label: string;
      read: Read;
      expected: unknown;
    }> = [
      {
        label: "沙盒不在",
        read: {},
        expected: undefined,
      },
      {
        label: "有沙盒、会话行不在",
        read: { findSandboxById: async () => sandboxRow },
        expected: { sandbox: sandboxRow, session: undefined, lastReceiptSeq: 0 },
      },
      {
        label: "有会话、刚拉起：没人话、没代理条目、没回执",
        read: {
          findSandboxById: async () => sandboxRow,
          findSessionById: async () => sessionRow(),
        },
        expected: {
          sandbox: sandboxRow,
          session: {
            status: "running",
            working: false,
            lastSeq: 0,
            lastExitReason: null,
            lastHumanEntry: null,
            lastAgentEntrySeq: 0,
          },
          lastReceiptSeq: 0,
        },
      },
      {
        label: "人回过话、代理开了工、停过、有回执",
        read: {
          findSandboxById: async () => ({ ...sandboxRow, mergedById: ALICE }),
          findSessionById: async () =>
            sessionRow({ status: "stopped", working: true, lastSeq: 7, lastExitReason: "person" }),
          lastHumanEntry: async () => humanEntry(5),
          lastAgentEntrySeq: async () => 7,
          lastReceiptSeqOfSession: async () => 42,
        },
        expected: {
          sandbox: { ...sandboxRow, mergedById: ALICE },
          session: {
            status: "stopped",
            working: true,
            lastSeq: 7,
            lastExitReason: "person",
            lastHumanEntry: { seq: 5, at, senderId: ALICE },
            lastAgentEntrySeq: 7,
          },
          lastReceiptSeq: 42,
        },
      },
      {
        label: "最后一条 user 条目的 senderId 读出来是空（不该发生）：当没有人话",
        read: {
          findSandboxById: async () => sandboxRow,
          findSessionById: async () => sessionRow(),
          lastHumanEntry: async () => humanEntry(3, null),
        },
        expected: {
          sandbox: sandboxRow,
          session: {
            status: "running",
            working: false,
            lastSeq: 0,
            lastExitReason: null,
            lastHumanEntry: null,
            lastAgentEntrySeq: 0,
          },
          lastReceiptSeq: 0,
        },
      },
    ];
    for (const testCase of cases) {
      const { ctx } = fake(testCase.read);
      const snapshot = await sandboxSnapshot(ctx, SANDBOX);
      expect(snapshot, testCase.label).toEqual(testCase.expected);
    }
  });

  it("快照恰好三个键；沙盒行原样带出，含 mergedById；只读库的那几个读都用上", async () => {
    const touched: string[] = [];
    const { ctx } = fake({
      findSandboxById: async () => {
        touched.push("findSandboxById");
        return sandboxRow;
      },
      findSessionById: async () => {
        touched.push("findSessionById");
        return sessionRow();
      },
      lastHumanEntry: async () => {
        touched.push("lastHumanEntry");
        return undefined;
      },
      lastAgentEntrySeq: async () => {
        touched.push("lastAgentEntrySeq");
        return 0;
      },
      lastReceiptSeqOfSession: async () => {
        touched.push("lastReceiptSeqOfSession");
        return 0;
      },
    });
    const snapshot = await sandboxSnapshot(ctx, SANDBOX);
    expect(Object.keys(snapshot ?? {})).toEqual(["sandbox", "session", "lastReceiptSeq"]);
    expect(snapshot?.sandbox).toBe(sandboxRow);
    expect(snapshot?.sandbox.mergedById).toBeNull();
    expect(Object.keys(snapshot?.session ?? {})).toEqual([
      "status",
      "working",
      "lastSeq",
      "lastExitReason",
      "lastHumanEntry",
      "lastAgentEntrySeq",
    ]);
    expect(touched).toEqual([
      "findSandboxById",
      "findSessionById",
      "lastHumanEntry",
      "lastAgentEntrySeq",
      "lastReceiptSeqOfSession",
    ]);
  });
});

describe("sessionReceipts 的过滤（规格 Q-33、Q-51）", () => {
  it("表驱动：after 与 limit 原样传给 receiptsAfter，filters 里只多一个 sessionId", async () => {
    const rows = [receipt(3), receipt(4)];
    const { ctx, receiptCalls } = fake({ receiptsAfter: async () => rows });
    const cases: Array<[number, number]> = [
      [0, 50],
      [2, 50],
      [4, 1],
    ];
    for (const [after, limit] of cases) {
      expect(await sessionReceipts(ctx, SESSION, after, limit)).toBe(rows);
      expect(receiptCalls.at(-1)).toEqual({ after, limit, filters: { sessionId: SESSION } });
    }
    expect(receiptCalls).toHaveLength(cases.length);
  });
});
