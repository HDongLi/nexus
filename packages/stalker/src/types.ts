import { z } from "zod";

/**
 * 零业务依赖任务追溯协议的核心类型、有序八态基、三维方向切片、五元组守卫状态与 6 键回执 Schema
 * （2026-12-10 T-0119，设计 3A §1.1–§1.4）。
 */

/** 有序八态基：前 6 个为在途瞬态 T(0..5)，后 2 个为吸收/违约边界态 (6..7)。 */
export const STALKER_MATRIX_STATES = [
  "opinion", // 0: Op 意见
  "query", // 1: Qu 提问
  "request", // 2: Rq 请示
  "directive", // 3: Dr 指令
  "pledge", // 4: Pl 承诺（必带有限死线）
  "report", // 5: Rp 汇报
  "declare", // 6: Dc 宣告（全零闭合吸收）
  "expired", // 7: Ex 超期违约（仅 clock 算子触发）
] as const;
export type StalkerMatrixState = (typeof STALKER_MATRIX_STATES)[number];
export const stalkerMatrixStateSchema = z.enum(STALKER_MATRIX_STATES);

/** 6 个在途瞬态子集 T(0..5)。 */
export const STALKER_TRANSIENT_STATES = [
  "opinion",
  "query",
  "request",
  "directive",
  "pledge",
  "report",
] as const;
export type StalkerTransientState = (typeof STALKER_TRANSIENT_STATES)[number];

/** 2 个吸收/违约边界态 (6..7)。 */
export const STALKER_ABSORBING_STATES = ["declare", "expired"] as const;
export type StalkerAbsorbingState = (typeof STALKER_ABSORBING_STATES)[number];

/** 开卷首步（current === null）唯一合法集合。 */
export const STALKER_INITIAL_STATES = ["opinion", "directive", "pledge", "request"] as const;
export type StalkerInitialState = (typeof STALKER_INITIAL_STATES)[number];

/** 八态基中文展示标签。 */
export const STALKER_STATE_LABELS: Readonly<Record<StalkerMatrixState, string>> = {
  opinion: "意见",
  query: "提问",
  request: "请示",
  directive: "指令",
  pledge: "承诺",
  report: "汇报",
  declare: "宣告",
  expired: "超期违约",
};

/** 三维组织方向与权限切片（clock 仅限系统死线巡检器）。 */
export const STALKER_DIRECTIONS = ["up", "peer", "down", "clock"] as const;
export type StalkerDirection = (typeof STALKER_DIRECTIONS)[number];
export const stalkerDirectionSchema = z.enum(STALKER_DIRECTIONS);

export const STALKER_ACTOR_DIRECTIONS = ["up", "peer", "down"] as const;
export type StalkerActorDirection = (typeof STALKER_ACTOR_DIRECTIONS)[number];
export const stalkerActorDirectionSchema = z.enum(STALKER_ACTOR_DIRECTIONS);

/** 派生工作台状态与终态结论。 */
export const STALKER_STATUSES = [
  "open",
  "working",
  "blocked",
  "completed",
  "rejected",
  "expired",
] as const;
export type StalkerStatus = (typeof STALKER_STATUSES)[number];
export const stalkerStatusSchema = z.enum(STALKER_STATUSES);

export const STALKER_RESOLUTIONS = ["completed", "rejected"] as const;
export type StalkerResolution = (typeof STALKER_RESOLUTIONS)[number];
export const stalkerResolutionSchema = z.enum(STALKER_RESOLUTIONS);

export type StalkerReportOutcome = "done" | "failed";

/**
 * 唯一球权归属：只认组织责任主体（2026-12-12 T-0135，设计 §3.1，DEMO 角色/执行管道剥离）。
 * 原先与责任角色并列的 project_queue、sandbox_session 是技术执行载体，不是谁在负责：
 * 二者收进 agent_role，排队还是在沙盒里跑，改由正交的 executionStage 表达。
 */
export const STALKER_BALL_KINDS = [
  "system_admin",
  "project_admin",
  "agent_role",
  "submitter",
  "none",
] as const;
export type StalkerBallKind = (typeof STALKER_BALL_KINDS)[number];
export const stalkerBallKindSchema = z.enum(STALKER_BALL_KINDS);

/** 技术执行管道阶段：与球权正交，不进 8×8 状态基（设计 §3.1 非目标：不膨胀矩阵维数）。 */
export const STALKER_EXECUTION_STAGES = [
  "idle", // 空闲 / 等待人工决策或已封存
  "queued", // 已入工程队列等待执行器认领
  "in_sandbox", // 沙盒会话正在履约执行
  "awaiting_child", // 已派生并发子事务，挂起等待子单全部收口
] as const;
export type StalkerExecutionStage = (typeof STALKER_EXECUTION_STAGES)[number];
export const stalkerExecutionStageSchema = z.enum(STALKER_EXECUTION_STAGES);

/** 道义违约二分（设计 §3.2）：首次超期时按是否立过 pledge 永久锁定，救援后不回退。 */
export const STALKER_BREACH_KINDS = [
  "unaccepted_timeout", // 未接单超时：从未进入 pledge 承诺态便超期
  "pledge_breach", // 承诺后违约：已进入过 pledge 立约后未能按期交付
] as const;
export type StalkerBreachKind = (typeof STALKER_BREACH_KINDS)[number];
export const stalkerBreachKindSchema = z.enum(STALKER_BREACH_KINDS);

/** 在途父单可派生的子事务开卷态（根任务仍禁止裸发 query，设计 §3.3）。 */
export const STALKER_SUBITEM_KINDS = ["request", "query"] as const;
export type StalkerSubitemKind = (typeof STALKER_SUBITEM_KINDS)[number];
export const stalkerSubitemKindSchema = z.enum(STALKER_SUBITEM_KINDS);

export interface StalkerBallHolder {
  kind: StalkerBallKind;
  targetId: string | null;
  label: string;
}

export const stalkerBallHolderSchema = z.strictObject({
  kind: stalkerBallKindSchema,
  targetId: z.string().min(1).nullable(),
  label: z.string().min(1),
});

export const TERMINAL_BALL_HOLDER: StalkerBallHolder = {
  kind: "none",
  targetId: null,
  label: "已封存结案",
};

/** 连续提问与纵向跳数硬护栏常量。 */
export const STALKER_QUERY_STREAK_LIMIT = 2;
export const STALKER_DEFAULT_MAX_HOPS = 3;
export const STALKER_MIN_MAX_HOPS = 1;
export const STALKER_HARD_MAX_HOPS = 5;

/** 五元组守卫状态 S_t = (x_t, b_t, d_t, k_t, h_t) 及违约/封存不可变标记。 */
export interface StalkerGuardTuple {
  /** x_t：当前八态基位置 */
  state: StalkerMatrixState;
  /** b_t：当前唯一球权持有方（declare 态恒为 kind: "none"） */
  ballWith: StalkerBallHolder;
  /** d_t：当前步骤死线 ISO 时间戳（pledge 态必非空；declare 态恒为 null） */
  deadlineAt: string | null;
  /** k_t：连续提问计数器（初值 0，守卫 k_t < 2，转入非 query 态立即归零） */
  queryStreak: number;
  /** h_t：纵向转呈 / 分形拆解 / 打回返工累计跳数（初值 0，守卫 h_t < maxHops） */
  hopCount: number;
  /** H_max：跳数硬上限（1..5，缺省 3） */
  maxHops: number;
  /** 首次触发 expired 时永久锁死的违约时间戳；后续被 Dr/Dc 救援收口也永不擦除 */
  breachedAt: string | null;
  /** declare 终态结论（未封存时为 null） */
  resolution: StalkerResolution | null;
  /** 最近一次 report 的结果语义（区分 report 态的 open 与 blocked） */
  lastReportOutcome?: StalkerReportOutcome | null | undefined;
  /** 正交技术执行阶段（不参与矩阵判定；declare 封存时归 idle） */
  executionStage: StalkerExecutionStage;
  /** 是否曾立约：开卷或步进到达 pledge 即永久为真，同一追溯项生命周期内不回退 */
  hasPledged: boolean;
  /** 首次超期时锁定的违约性质；未超期为 null，救援重派后仍保留 */
  breachKind: StalkerBreachKind | null;
}

/** 由五元组机械派生的工作台展示态。 */
export interface StalkerDerivedView {
  status: StalkerStatus;
  lastAct: StalkerMatrixState;
  ballWith: StalkerBallHolder;
  expectedNext: StalkerMatrixState[];
  deadlineAt: string | null;
  isTerminal: boolean;
}

export type StalkerRejectCode =
  | "stalker_already_terminal"
  | "stalker_illegal_transition"
  | "stalker_unauthorized_direction"
  | "stalker_query_limit_exceeded"
  | "stalker_hop_limit_exceeded"
  | "stalker_pledge_requires_deadline";

/** 6 键完工回执标准 Schema（与 modules/sessions 回执载荷同构，零反向模块依赖）。 */
export const stalkerReceiptAskSchema = z.strictObject({
  title: z.string().min(1),
  options: z.array(z.string().min(1)).min(2),
  key: z.string().min(1),
});

export const stalkerReceiptEmitSchema = z.strictObject({
  type: z.string().min(1),
  object: z.string().min(1),
  summary: z.string().min(1),
});

export const stalkerReceiptPayloadSchema = z.strictObject({
  status: z.enum(["done", "blocked", "failed"]),
  report: z.string().min(1),
  asks: z.array(stalkerReceiptAskSchema).optional(),
  emits: z.array(stalkerReceiptEmitSchema).optional(),
  text: z.string().nullable().optional(),
  audience: z.enum(["user", "platform"]).optional(),
});
export type StalkerReceiptPayload = z.output<typeof stalkerReceiptPayloadSchema>;
