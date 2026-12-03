import { feedbackStatusSchema, type FeedbackStatus } from "./schemas.ts";

/** 行上的状态字符串翻成词表里的那个（代码写错了就抛：库里不该有表外的状态，检查约束也拦着）。 */
export function statusOf(value: string): FeedbackStatus {
  const parsed = feedbackStatusSchema.safeParse(value);
  if (!parsed.success) throw new Error(`意见的状态不在词表里：${value}`);
  return parsed.data;
}

/**
 * 状态机（规格 FB-16、FB-17 的转移表，设计 11「行为」）：五个状态、三种人、十二行转移，表外一律拒绝。
 * 纯函数、纯数据：路由和用例共用这一份表，单元测试表驱动（FB-17 的验收）。
 *
 * 三种人：分拣人（这一片里就是管理员，由路由的访问级别保证）、提交人（caller.id 等于意见的 created_by_id）、
 * 平台（只有收场的处置和对账，没有 HTTP 入口）。用例先自己判「是不是本人」「是不是管理员」，再把人带进来问表。
 */

export type Actor = "triager" | "submitter" | "platform";

/** 八个动作（规格 FB-17 的枚举）加上「提交」——提交没有「现在」，单独一行。 */
export type Action =
  | "create"
  | "accept"
  | "reject"
  | "question"
  | "reply"
  | "task_done"
  | "task_failed"
  | "note"
  | "like";

export const STATUSES = ["pending", "questioned", "queued", "done", "rejected"] as const;
export const ACTORS: readonly Actor[] = ["triager", "submitter", "platform"];
/** 验收里枚举用的八个：不含 create。 */
export const ACTIONS: readonly Action[] = [
  "accept",
  "reject",
  "question",
  "reply",
  "task_done",
  "task_failed",
  "note",
  "like",
];

export interface Verdict {
  /** 之后的状态；不变的就是原来的那个。 */
  to: FeedbackStatus;
  /** 这次留言是不是重开（只有追加留言用得上）。 */
  reopened: boolean;
}

export type Rejection =
  | { allowed: false; code: "not_pending" }
  | { allowed: false; code: "item_queued" }
  /** 没有入口到得了的组合：不回码。 */
  | { allowed: false; code?: undefined };

export type Decision = ({ allowed: true } & Verdict) | Rejection;

/** 表的一行。from 是 null 表示「还没有意见」（提交）；"*" 表示任何状态。 */
interface Row {
  from: FeedbackStatus | null | "*";
  actor: Actor | "*";
  action: Action;
  to?: FeedbackStatus | "*";
  reopened?: boolean;
}

/**
 * 十二行，次序和规格的表一致。第 11 行（内部备注）和第 12 行（点赞）的 from 是任何状态；
 * 第 12 行的人是「登录的人」——三种人都算。
 */
export const TRANSITIONS: readonly Row[] = [
  { from: null, actor: "submitter", action: "create", to: "pending" },
  { from: "pending", actor: "triager", action: "accept", to: "queued" },
  { from: "pending", actor: "triager", action: "reject", to: "rejected" },
  { from: "pending", actor: "triager", action: "question", to: "questioned" },
  { from: "pending", actor: "submitter", action: "reply", to: "pending", reopened: false },
  { from: "questioned", actor: "submitter", action: "reply", to: "pending", reopened: true },
  { from: "done", actor: "submitter", action: "reply", to: "pending", reopened: true },
  { from: "rejected", actor: "submitter", action: "reply", to: "pending", reopened: true },
  { from: "queued", actor: "platform", action: "task_done", to: "done" },
  { from: "queued", actor: "platform", action: "task_failed", to: "pending" },
  { from: "*", actor: "triager", action: "note", to: "*" },
  { from: "*", actor: "*", action: "like", to: "*" },
];

/** 表外里要回码的只有两种（规格 FB-17、FB-14）；其余的到不了用例。 */
function reject(status: FeedbackStatus | null, actor: Actor, action: Action): Rejection {
  if (
    status !== null &&
    actor === "triager" &&
    (action === "accept" || action === "reject" || action === "question")
  ) {
    return { allowed: false, code: "not_pending" };
  }
  if (status === "queued" && actor === "submitter" && action === "reply") {
    return { allowed: false, code: "item_queued" };
  }
  return { allowed: false };
}

/** 问表：现在是什么状态、谁、做什么 → 允许就去哪个状态，不允许就是拒绝（带要回的码，如果有）。 */
export function decide(status: FeedbackStatus | null, actor: Actor, action: Action): Decision {
  const row = TRANSITIONS.find(
    (candidate) =>
      candidate.action === action &&
      (candidate.from === status || candidate.from === "*") &&
      (candidate.actor === actor || candidate.actor === "*"),
  );
  if (row === undefined) return reject(status, actor, action);
  const to = row.to ?? "*";
  // 「任何状态」的行：之后还是原来的那个状态；没有意见（null）谈不上任何状态，上面已经对不上它。
  if (to === "*") {
    if (status === null) return reject(status, actor, action);
    return { allowed: true, to: status, reopened: false };
  }
  return { allowed: true, to, reopened: row.reopened ?? false };
}
