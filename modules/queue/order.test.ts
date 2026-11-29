import { describe, expect, it } from "vitest";
import { compareForDispatch, orderForList, PRIORITY_ORDER, pickNext, priorityOf } from "./order.ts";
import type { TaskRow } from "./repo.ts";

/**
 * 派发次序与清单次序（规格 Q-16、Q-40 的单元验收）：三档混排、两条都置顶、同优先级按先后。表驱动，不碰数据库。
 */

const T0 = new Date("2026-11-29T00:00:00.000Z").getTime();
let seq = 0;

function row(input: Partial<TaskRow> & { id: string }): TaskRow {
  seq += 1;
  return {
    projectId: "00000000-0000-4000-8000-000000000001",
    text: "x",
    priority: "normal",
    pinnedAt: null,
    status: "queued",
    reason: "",
    createdById: null,
    source: "api",
    dedupeKey: null,
    attempt: 1,
    sandboxId: null,
    mergeCommit: null,
    createdAt: new Date(T0 + seq * 1000),
    dispatchedAt: null,
    finishedAt: null,
    dispatchStartedAt: null,
    dispatchFailures: 0,
    idleSince: null,
    receiptSeq: 0,
    conflictRounds: 0,
    mergeFailures: 0,
    waitingSeq: null,
    waitingReceiptSeq: null,
    disposeSandboxId: null,
    disposedAt: null,
    ...input,
  };
}

const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);

describe("三档的次序（规格 Q-11）", () => {
  it("high 在前、normal 居中、low 最后", () => {
    expect(PRIORITY_ORDER).toEqual(["high", "normal", "low"]);
    expect(priorityOf("low")).toBe("low");
    expect(() => priorityOf("urgent")).toThrow(/不认识/);
  });
});

describe("派发次序 compareForDispatch（规格 Q-16）", () => {
  it("三档混排：入队的先后是 low、normal、high，派发次序是 high、normal、low", () => {
    const low = row({ id: "a", priority: "low" });
    const normal = row({ id: "b", priority: "normal" });
    const high = row({ id: "c", priority: "high" });
    expect([low, normal, high].sort(compareForDispatch).map((task) => task.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
  });

  it("同优先级按入队先后；同一时刻按编号定先后", () => {
    const older = row({ id: "b", createdAt: at(1) });
    const newer = row({ id: "a", createdAt: at(2) });
    expect([newer, older].sort(compareForDispatch).map((task) => task.id)).toEqual(["b", "a"]);
    const sameTime = [row({ id: "b", createdAt: at(1) }), row({ id: "a", createdAt: at(1) })];
    expect(sameTime.sort(compareForDispatch).map((task) => task.id)).toEqual(["a", "b"]);
  });

  it("置顶的在前，哪怕优先级最低；后置顶的先", () => {
    const high = row({ id: "h", priority: "high" });
    const pinnedEarly = row({ id: "p1", priority: "low", pinnedAt: at(1) });
    const pinnedLate = row({ id: "p2", priority: "low", pinnedAt: at(2) });
    expect([high, pinnedEarly, pinnedLate].sort(compareForDispatch).map((t) => t.id)).toEqual([
      "p2",
      "p1",
      "h",
    ]);
  });

  it("pickNext 取排队里排在最前的那条：空的是 undefined", () => {
    const low = row({ id: "a", priority: "low" });
    const high = row({ id: "c", priority: "high" });
    expect(pickNext([low, high])?.id).toBe("c");
    expect(pickNext([])).toBeUndefined();
  });
});

describe("清单次序 orderForList（规格「路由与总则」）", () => {
  it("没收场的在前：排队、在跑、等人；其后已收场的，新的在前", () => {
    const waiting = row({ id: "w", status: "waiting" });
    const queued2 = row({ id: "q2", priority: "low" });
    const queued1 = row({ id: "q1", priority: "high" });
    const running = row({ id: "r", status: "running" });
    const older = row({ id: "d1", status: "done", finishedAt: at(1) });
    const newer = row({ id: "d2", status: "failed", finishedAt: at(5) });
    const list = orderForList([waiting, queued2, running, queued1], [older, newer]);
    expect(list.map((task) => task.id)).toEqual(["q1", "q2", "r", "w", "d2", "d1"]);
  });

  it("同一状态里的排队的按派发次序：置顶的排最前", () => {
    const plain = row({ id: "plain", priority: "high" });
    const pinned = row({ id: "pinned", priority: "low", pinnedAt: at(3) });
    expect(orderForList([plain, pinned], []).map((task) => task.id)).toEqual(["pinned", "plain"]);
  });
});
