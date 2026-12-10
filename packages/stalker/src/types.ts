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

/** 唯一球权归属角色类别。 */
export const STALKER_BALL_KINDS = [
  "system_admin",
  "project_admin",
  "project_queue",
  "sandbox_session",
  "submitter",
  "none",
] as const;
export type StalkerBallKind = (typeof STALKER_BALL_KINDS)[number];
export const stalkerBallKindSchema = z.enum(STALKER_BALL_KINDS);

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
