import { describe, expect, it } from "vitest";
import { feedbackStatusSchema, type FeedbackStatus } from "./schemas.ts";
import {
  ACTIONS,
  ACTORS,
  STATUSES,
  TRANSITIONS,
  decide,
  statusOf,
  type Action,
  type Actor,
} from "./state.ts";

/**
 * 状态机表驱动（规格 FB-16、FB-17 的验收；设计 11「验证」的单元那一行）：十二行逐行允许，
 * 再枚举「五个状态 × 八个动作 × 三种人」里表外的全部组合断言拒绝。不碰数据库。
 */

/** 规格的表，逐行写成断言的输入：现在、谁、做什么、之后、重开与否。 */
const TABLE: ReadonlyArray<[FeedbackStatus | null, Actor, Action, FeedbackStatus, boolean]> = [
  [null, "submitter", "create", "pending", false],
  ["pending", "triager", "accept", "queued", false],
  ["pending", "triager", "reject", "rejected", false],
  ["pending", "triager", "question", "questioned", false],
  ["pending", "submitter", "reply", "pending", false],
  ["questioned", "submitter", "reply", "pending", true],
  ["done", "submitter", "reply", "pending", true],
  ["rejected", "submitter", "reply", "pending", true],
  ["queued", "platform", "task_done", "done", false],
  ["queued", "platform", "task_failed", "pending", false],
];

describe("状态词表（FB-16）", () => {
  it("五个状态，次序照规格；表外的字符串翻不成状态", () => {
    expect([...STATUSES]).toEqual(["pending", "questioned", "queued", "done", "rejected"]);
    expect(feedbackStatusSchema.options).toHaveLength(5);
    expect(() => statusOf("new")).toThrow();
    expect(statusOf("queued")).toBe("queued");
  });
});

describe("十二行逐行允许（FB-17）", () => {
  it("表恰好十二行", () => {
    expect(TRANSITIONS).toHaveLength(12);
  });

  for (const [index, [from, actor, action, to, reopened]] of TABLE.entries()) {
    it(`第 ${String(index + 1)} 行：${from ?? "（没有）"} + ${actor} + ${action} → ${to}`, () => {
      expect(decide(from, actor, action)).toEqual({ allowed: true, to, reopened });
    });
  }

  it("第 11 行：任何状态 + 分拣人 + 内部备注 → 不变", () => {
    for (const status of STATUSES) {
      expect(decide(status, "triager", "note"), status).toEqual({
        allowed: true,
        to: status,
        reopened: false,
      });
    }
    expect(decide(null, "triager", "note").allowed).toBe(false);
  });

  it("第 12 行：任何状态 + 登录的人（三种人都算）+ 点赞 → 不变", () => {
    for (const status of STATUSES) {
      for (const actor of ACTORS) {
        expect(decide(status, actor, "like"), `${status} ${actor}`).toEqual({
          allowed: true,
          to: status,
          reopened: false,
        });
      }
    }
  });
});

describe("表外全拒（FB-17）", () => {
  /** 表内允许的组合，写成「状态|人|动作」的集合，枚举时对着它判。 */
  const allowed = new Set<string>();
  for (const [from, actor, action] of TABLE) allowed.add(`${from ?? ""}|${actor}|${action}`);
  for (const status of STATUSES) {
    allowed.add(`${status}|triager|note`);
    for (const actor of ACTORS) allowed.add(`${status}|${actor}|like`);
  }

  it("五个状态 × 八个动作 × 三种人：120 个组合里表内 29 个一律允许，表外 91 个一律拒绝", () => {
    expect(ACTIONS).toHaveLength(8);
    expect(ACTORS).toHaveLength(3);
    let inside = 0;
    let outside = 0;
    for (const status of STATUSES) {
      for (const action of ACTIONS) {
        for (const actor of ACTORS) {
          const key = `${status}|${actor}|${action}`;
          const verdict = decide(status, actor, action);
          if (allowed.has(key)) {
            expect(verdict.allowed, key).toBe(true);
            inside += 1;
          } else {
            expect(verdict.allowed, key).toBe(false);
            outside += 1;
          }
        }
      }
    }
    expect(inside).toBe(29);
    expect(outside).toBe(91);
  });

  it("表外里要回码的只有两种：不是待分拣的接受/驳回/追问是 not_pending；已进队列的留言是 item_queued", () => {
    for (const status of ["questioned", "queued", "done", "rejected"] as const) {
      for (const action of ["accept", "reject", "question"] as const) {
        expect(decide(status, "triager", action), `${status} ${action}`).toEqual({
          allowed: false,
          code: "not_pending",
        });
      }
    }
    expect(decide("queued", "submitter", "reply")).toEqual({ allowed: false, code: "item_queued" });
  });

  it("其余表外的不带码：平台替人分拣、分拣人替提交人留言、分拣人标完结、从已进队列撤回、没有意见就留言", () => {
    for (const [status, actor, action] of [
      ["pending", "platform", "accept"],
      ["pending", "triager", "reply"],
      ["pending", "platform", "task_done"],
      ["queued", "triager", "task_failed"],
      ["pending", "submitter", "reject"],
      ["done", "triager", "task_done"],
      [null, "submitter", "reply"],
      [null, "triager", "accept"],
      [null, "platform", "task_done"],
    ] as const) {
      expect(decide(status, actor, action), `${String(status)} ${actor} ${action}`).toEqual({
        allowed: false,
      });
    }
  });
});
