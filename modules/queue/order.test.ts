import { describe, expect, it } from "vitest";
import { compareForDispatch, orderForList, PRIORITY_ORDER, pickNext, priorityOf } from "./order.ts";
import type { TaskRow } from "./repo.ts";

/**
 * 派发次序与清单次序（规格 Q-16、Q-40 的单元验收）：三档混排、两条都置顶、同优先级按先后，
 * 同一毫秒里连着入队的按库记的入队次序（第 5 片审查 D-07，2026-12-03 T-0044）。表驱动，不碰数据库。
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
    /** 库记的入队次序：缺省跟着夹具的先后走，和 created_at 不打架。 */
    enqueueSeq: seq,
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

  it("同优先级按入队先后（不同毫秒）：入队早的先，哪怕编号靠后、库记的入队次序也靠后", () => {
    const older = row({ id: "b", createdAt: at(1), enqueueSeq: 90 });
    const newer = row({ id: "a", createdAt: at(2), enqueueSeq: 2 });
    expect([newer, older].sort(compareForDispatch).map((task) => task.id)).toEqual(["b", "a"]);
  });

  it("同一毫秒里连着入队：清单次序、派发的头一条都是入队的先后，不是编号的先后（审查 D-07）", () => {
    // 时钟不动：四条的入队时刻一模一样。编号故意倒着起——按编号排，次序正好倒过来（原先就是这么排的）。
    const same = at(0);
    const first = row({ id: "d", createdAt: same, enqueueSeq: 1 });
    const second = row({ id: "c", createdAt: same, enqueueSeq: 2 });
    const third = row({ id: "b", createdAt: same, enqueueSeq: 3 });
    const fourth = row({ id: "a", createdAt: same, enqueueSeq: 4 });
    const shuffled = [third, first, fourth, second];
    expect(shuffled.sort(compareForDispatch).map((task) => task.id)).toEqual(["d", "c", "b", "a"]);
    expect(pickNext(shuffled)?.id).toBe("d");
    expect(orderForList(shuffled, []).map((task) => task.id)).toEqual(["d", "c", "b", "a"]);
  });

  it("次序分四档，高档压过低档：置顶、优先级、入队时刻、同一毫秒里的入队次序——每一档都有一条「低档全反着」的对照", () => {
    const cases: Array<{ tier: string; front: TaskRow; back: TaskRow }> = [
      {
        tier: "置顶",
        // 置顶的那条：优先级最低、入队最晚、编号最大。不置顶的那条样样都该在前，只输在没置顶。
        front: row({ id: "z", pinnedAt: at(9), priority: "low", createdAt: at(5), enqueueSeq: 9 }),
        back: row({ id: "a", pinnedAt: null, priority: "high", createdAt: at(1), enqueueSeq: 1 }),
      },
      {
        tier: "优先级",
        // high 的那条：入队更晚、编号更大。low 的那条入队更早，只输在优先级。
        front: row({ id: "z", priority: "high", createdAt: at(5), enqueueSeq: 9 }),
        back: row({ id: "a", priority: "low", createdAt: at(1), enqueueSeq: 1 }),
      },
      {
        tier: "入队时刻",
        // 入队早的那条：库记的入队次序反而靠后、编号更大（时钟回拨过的库里会这样）。不同毫秒的次序只看入队时刻。
        front: row({ id: "z", createdAt: at(1), enqueueSeq: 9 }),
        back: row({ id: "a", createdAt: at(5), enqueueSeq: 1 }),
      },
      {
        tier: "同一毫秒里的入队次序",
        // 入队时刻一模一样：先插进库的那条排前，哪怕编号更大。
        front: row({ id: "z", createdAt: at(3), enqueueSeq: 7 }),
        back: row({ id: "a", createdAt: at(3), enqueueSeq: 8 }),
      },
    ];
    for (const { tier, front, back } of cases) {
      expect(
        [back, front].sort(compareForDispatch).map((task) => task.id),
        tier,
      ).toEqual([front.id, back.id]);
      expect(pickNext([back, front])?.id, tier).toBe(front.id);
    }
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
