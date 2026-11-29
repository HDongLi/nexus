import { describe, expect, it } from "vitest";
import { canTransition, TRANSITIONS, statusOf } from "./transitions.ts";

/**
 * 状态迁移表（规格 Q-13）：表里有的路走得通，表外一律拒绝。单元测试表驱动，不碰数据库。
 */

const ALL = ["queued", "running", "waiting", "done", "failed", "canceled"] as const;

/** 规格那张表逐行：从、到、什么时候。 */
const SPEC: ReadonlyArray<[string, string]> = [
  ["queued", "running"],
  // 规格表里没有的一条，实现时补的（2026-11-29，见 transitions.ts 的头注）：派发连续不成满 3 次，
  // 而没派成的任务一直在排队（置在跑只能在就绪之后，设计 05 的两段派发）。
  ["queued", "failed"],
  ["queued", "canceled"],
  ["running", "done"],
  ["running", "waiting"],
  ["running", "failed"],
  ["running", "canceled"],
  ["waiting", "running"],
  ["waiting", "done"],
  ["waiting", "canceled"],
  ["failed", "queued"],
  ["canceled", "queued"],
];

describe("状态迁移表（规格 Q-13）", () => {
  it("实现里的表和规格那张表逐行对得上，只多「排队 → 失败」一条（实现时补的，见上）", () => {
    const implemented = ALL.flatMap((from) => TRANSITIONS[from].map((to) => [from, to] as const));
    expect(implemented.sort()).toEqual([...SPEC].sort());
  });

  it("表内的迁移放行，表外的拒绝（36 种组合表驱动）", () => {
    for (const from of ALL) {
      for (const to of ALL) {
        // 状态不动的记账不是迁移（2026-11-29 实现定下）：同一种状态放行。
        const allowed = from === to || SPEC.some(([a, b]) => a === from && b === to);
        expect(canTransition(from, to), `${from} → ${to}`).toBe(allowed);
      }
    }
  });

  it("状态不动的记账不是迁移：同一种状态放行", () => {
    for (const status of ALL) expect(canTransition(status, status)).toBe(true);
  });

  it("已收场的只有重试一条出路；没有「在跑 → 排队」", () => {
    expect(canTransition("done", "queued")).toBe(false);
    expect(canTransition("running", "queued")).toBe(false);
    expect(canTransition("waiting", "failed")).toBe(false);
  });

  it("行上的状态读出来认一次：不认识的当场抛", () => {
    expect(statusOf("queued")).toBe("queued");
    expect(() => statusOf("pending")).toThrow(/不认识/);
  });
});
