import {
  STALKER_DEFAULT_MAX_HOPS,
  STALKER_HARD_MAX_HOPS,
  STALKER_INITIAL_STATES,
  STALKER_MATRIX_STATES,
  STALKER_MIN_MAX_HOPS,
  STALKER_QUERY_STREAK_LIMIT,
  STALKER_SUBITEM_KINDS,
  TERMINAL_BALL_HOLDER,
  type StalkerBallHolder,
  type StalkerDerivedView,
  type StalkerDirection,
  type StalkerExecutionStage,
  type StalkerGuardTuple,
  type StalkerMatrixState,
  type StalkerRejectCode,
  type StalkerReportOutcome,
  type StalkerResolution,
  type StalkerStatus,
} from "./types.ts";

/**
 * 声明式 8×8 布尔状态转移矩阵 STALKER_TRANSITION_MATRIX 与五元组守卫引擎
 * （2026-12-10 T-0119，设计 3A §1.2–§1.3）。
 *
 * 行 = 当前态 x_t，列 = 下一态 x_{t+1}，顺序严格为：
 * [0: opinion, 1: query, 2: request, 3: directive, 4: pledge, 5: report, 6: declare, 7: expired]
 */
// 列序:               Op  Qu  Rq  Dr  Pl  Rp  Dc  Ex
export const STALKER_TRANSITION_MATRIX: readonly (readonly (0 | 1)[])[] = [
  /* 0: opinion   */ [0, 1, 1, 1, 1, 1, 1, 1],
  /* 1: query     */ [1, 1, 1, 0, 0, 1, 0, 1],
  /* 2: request   */ [0, 1, 1, 1, 0, 0, 1, 1],
  /* 3: directive */ [0, 1, 1, 1, 1, 1, 1, 1],
  /* 4: pledge    */ [0, 1, 1, 1, 0, 1, 0, 1],
  /* 5: report    */ [0, 1, 1, 1, 0, 0, 1, 1],
  /* 6: declare   */ [0, 0, 0, 0, 0, 0, 0, 0],
  /* 7: expired   */ [0, 0, 0, 1, 0, 0, 1, 0],
] as const;

/** 三维组织方向允许发出的目标动作基切片（declare 与 expired 叠加额外核验门禁）。 */
export const STALKER_DIRECTION_SLICE: Readonly<
  Record<StalkerDirection, readonly StalkerMatrixState[]>
> = {
  peer: ["opinion", "query", "pledge", "report"],
  up: ["opinion", "query", "request", "pledge", "report"],
  down: ["opinion", "query", "directive", "declare"],
  clock: ["expired"],
} as const;

const STATE_INDEX: Readonly<Record<StalkerMatrixState, number>> = {
  opinion: 0,
  query: 1,
  request: 2,
  directive: 3,
  pledge: 4,
  report: 5,
  declare: 6,
  expired: 7,
};

export function getStalkerStateIndex(state: StalkerMatrixState): number {
  return STATE_INDEX[state];
}

export function isMatrixTransitionAllowed(
  from: StalkerMatrixState,
  to: StalkerMatrixState,
): boolean {
  const row = STALKER_TRANSITION_MATRIX[STATE_INDEX[from]];
  return row?.[STATE_INDEX[to]] === 1;
}

/** 受纵向跳数守卫 h_t < maxHops 约束并递增 h_t 的五条边（设计 3A §1.3 第 3 步）。 */
export function isHopGuardedTransition(from: StalkerMatrixState, to: StalkerMatrixState): boolean {
  if (from === "request" && to === "request") return true;
  if (to === "directive") {
    return from === "directive" || from === "pledge" || from === "report" || from === "expired";
  }
  return false;
}

function defaultBallHolderFor(state: StalkerMatrixState): StalkerBallHolder {
  switch (state) {
    case "opinion":
      return { kind: "system_admin", targetId: null, label: "系统管理员" };
    case "query":
    case "request":
    case "report":
    case "expired":
      return { kind: "project_admin", targetId: null, label: "工程管理员" };
    case "directive":
      // 2026-12-12 T-0135：球归组织责任主体「代理角色」，排队/沙盒改由 executionStage 表达
      return { kind: "agent_role", targetId: null, label: "代理角色待接令" };
    case "pledge":
      return { kind: "agent_role", targetId: null, label: "代理角色履约中" };
    case "declare":
      return TERMINAL_BALL_HOLDER;
  }
}

function normalizeMaxHops(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return STALKER_DEFAULT_MAX_HOPS;
  const rounded = Math.trunc(raw);
  return Math.min(STALKER_HARD_MAX_HOPS, Math.max(STALKER_MIN_MAX_HOPS, rounded));
}

/** 计算给定五元组下一步真正合法的言语行为集合（动态剔除 k>=2 的 query 与 h>=maxHops 的跳数边）。 */
export function computeExpectedNext(
  current: StalkerGuardTuple | null,
  options?: { includeClock?: boolean | undefined },
): StalkerMatrixState[] {
  if (current === null) return [...STALKER_INITIAL_STATES];
  if (current.state === "declare") return [];
  const row = STALKER_TRANSITION_MATRIX[STATE_INDEX[current.state]];
  if (row === undefined) return [];

  const includeClock = options?.includeClock === true;
  const out: StalkerMatrixState[] = [];
  for (let col = 0; col < STALKER_MATRIX_STATES.length; col++) {
    if (row[col] !== 1) continue;
    const candidate = STALKER_MATRIX_STATES[col];
    if (candidate === undefined) continue;
    if (candidate === "expired") {
      if (includeClock && current.deadlineAt !== null) out.push(candidate);
      continue;
    }
    if (candidate === "query" && current.queryStreak >= STALKER_QUERY_STREAK_LIMIT) continue;
    if (isHopGuardedTransition(current.state, candidate) && current.hopCount >= current.maxHops) {
      continue;
    }
    out.push(candidate);
  }
  return out;
}

/** 由五元组机械派生工作台展示态（设计 3A §1.2）。 */
export function deriveStalkerView(tuple: StalkerGuardTuple): StalkerDerivedView {
  let status: StalkerStatus;
  let isTerminal = false;
  switch (tuple.state) {
    case "declare":
      status = tuple.resolution ?? "completed";
      isTerminal = true;
      break;
    case "expired":
      status = "expired";
      break;
    case "pledge":
      status = "working";
      break;
    case "query":
    case "request":
      status = "blocked";
      break;
    case "report":
      status = tuple.lastReportOutcome === "failed" ? "blocked" : "open";
      break;
    case "opinion":
    case "directive":
      status = "open";
      break;
  }
  return {
    status,
    lastAct: tuple.state,
    ballWith: tuple.ballWith,
    expectedNext: isTerminal ? [] : computeExpectedNext(tuple),
    deadlineAt: tuple.deadlineAt,
    isTerminal,
  };
}

export interface AdvanceStalkerInput {
  to: StalkerMatrixState;
  direction: StalkerDirection;
  occurredAt?: string | undefined;
  ballWith?: StalkerBallHolder | undefined;
  deadlineAt?: string | null | undefined;
  resolution?: StalkerResolution | undefined;
  gateVerified?: boolean | undefined;
  reportOutcome?: StalkerReportOutcome | undefined;
  maxHops?: number | undefined;
  /** 显式改写正交执行阶段；省略时沿用当前阶段（开卷缺省 idle），declare 恒归 idle */
  executionStage?: StalkerExecutionStage | undefined;
  /** 在途父单派生子事务开卷：放行 STALKER_SUBITEM_KINDS（request / query） */
  isSubitem?: boolean | undefined;
}

export interface AdvanceStalkerSuccess {
  ok: true;
  next: StalkerGuardTuple;
  view: StalkerDerivedView;
  status: StalkerStatus;
  expectedNext: StalkerMatrixState[];
  isTerminal: boolean;
}

export interface AdvanceStalkerFailure {
  ok: false;
  code: StalkerRejectCode;
  message: string;
  expectedNext: StalkerMatrixState[];
}

export type AdvanceStalkerResult = AdvanceStalkerSuccess | AdvanceStalkerFailure;

function isDirectionPermitted(
  current: StalkerGuardTuple | null,
  input: AdvanceStalkerInput,
  occurredAtMs: number,
): boolean {
  const { to, direction, gateVerified } = input;
  if (to === "expired") {
    if (direction !== "clock" || current === null || current.deadlineAt === null) return false;
    const deadlineMs = Date.parse(current.deadlineAt);
    return Number.isFinite(deadlineMs) && occurredAtMs >= deadlineMs;
  }
  if (direction === "clock") return false;
  // Ex 救援收口仅对上级权威 down 切片开放（设计 3A §1.3 表第 7 行）
  if (current?.state === "expired" && direction !== "down") return false;
  if (to === "declare") {
    return direction === "down" || (direction === "peer" && gateVerified === true);
  }
  return STALKER_DIRECTION_SLICE[direction].includes(to);
}

/** O(1) 纯函数状态步进与守卫判定引擎（设计 3A §1.3）。 */
export function advanceStalker(
  current: StalkerGuardTuple | null,
  input: AdvanceStalkerInput,
): AdvanceStalkerResult {
  const fallbackExpected = computeExpectedNext(current);

  // 1. 查开卷白名单或 8×8 转移矩阵
  if (current === null) {
    const openable: readonly string[] =
      input.isSubitem === true ? STALKER_SUBITEM_KINDS : STALKER_INITIAL_STATES;
    if (!openable.includes(input.to)) {
      return {
        ok: false,
        code: "stalker_illegal_transition",
        message: `开卷首步不允许直接进入 ${input.to}`,
        expectedNext: fallbackExpected,
      };
    }
  } else if (current.state === "declare") {
    return {
      ok: false,
      code: "stalker_already_terminal",
      message: "当前案卷已处于 declare 封存终态，不可继续转移",
      expectedNext: [],
    };
  } else if (!isMatrixTransitionAllowed(current.state, input.to)) {
    return {
      ok: false,
      code: "stalker_illegal_transition",
      message: `8×8 转移矩阵禁止 ${current.state} → ${input.to}`,
      expectedNext: fallbackExpected,
    };
  }

  // 2. 查三维方向与权限切片（含 clock 死线到期核验）
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const occurredAtMs = Date.parse(occurredAt);
  if (!Number.isFinite(occurredAtMs) || !isDirectionPermitted(current, input, occurredAtMs)) {
    return {
      ok: false,
      code: "stalker_unauthorized_direction",
      message: `方向切片 ${input.direction} 无权触发目标态 ${input.to}`,
      expectedNext: fallbackExpected,
    };
  }

  // 3. 查数值守卫（k_t < 2、h_t < maxHops、pledge 必带未来有限死线）
  const maxHops = current !== null ? current.maxHops : normalizeMaxHops(input.maxHops);
  const prevQueryStreak = current?.queryStreak ?? 0;
  if (input.to === "query" && prevQueryStreak >= STALKER_QUERY_STREAK_LIMIT) {
    return {
      ok: false,
      code: "stalker_query_limit_exceeded",
      message: "连续提问已达 2 次上限，请升格为 request 请示或提交 report 汇报",
      expectedNext: fallbackExpected,
    };
  }

  const prevHopCount = current?.hopCount ?? 0;
  const incrementsHop = current !== null && isHopGuardedTransition(current.state, input.to);
  if (incrementsHop && prevHopCount >= maxHops) {
    return {
      ok: false,
      code: "stalker_hop_limit_exceeded",
      message: `纵向转呈或打回返工跳数已达上限 ${String(maxHops)}`,
      expectedNext: fallbackExpected,
    };
  }

  if (input.to === "pledge") {
    const deadlineMs =
      typeof input.deadlineAt === "string" ? Date.parse(input.deadlineAt) : Number.NaN;
    if (!Number.isFinite(deadlineMs) || deadlineMs <= occurredAtMs) {
      return {
        ok: false,
        code: "stalker_pledge_requires_deadline",
        message: "进入 pledge 承诺态必须提供晚于当前时间的有效死线 deadlineAt",
        expectedNext: fallbackExpected,
      };
    }
  }

  // 4. 计算新五元组 S_{t+1} 与精确 expectedNext
  const isDeclare = input.to === "declare";
  const isExpire = input.to === "expired";
  const nextDeadlineAt = isDeclare
    ? null
    : input.deadlineAt !== undefined
      ? input.deadlineAt
      : (current?.deadlineAt ?? null);
  const prevHasPledged = current?.hasPledged ?? false;
  const prevBreachKind = current?.breachKind ?? null;
  const next: StalkerGuardTuple = {
    state: input.to,
    ballWith: isDeclare
      ? TERMINAL_BALL_HOLDER
      : (input.ballWith ?? current?.ballWith ?? defaultBallHolderFor(input.to)),
    deadlineAt: nextDeadlineAt,
    queryStreak: input.to === "query" ? prevQueryStreak + 1 : 0,
    hopCount: incrementsHop ? prevHopCount + 1 : prevHopCount,
    maxHops,
    breachedAt: isExpire ? (current?.breachedAt ?? occurredAt) : (current?.breachedAt ?? null),
    resolution: isDeclare ? (input.resolution ?? "completed") : null,
    lastReportOutcome: input.to === "report" ? (input.reportOutcome ?? "done") : null,
    executionStage: isDeclare
      ? "idle"
      : (input.executionStage ?? current?.executionStage ?? "idle"),
    hasPledged: prevHasPledged || input.to === "pledge",
    // 违约性质只在首次进 expired 时锁一次（设计 §3.2）：后续 Ex→Dr 救援、再超期都不改写
    breachKind: isExpire
      ? (prevBreachKind ?? (prevHasPledged ? "pledge_breach" : "unaccepted_timeout"))
      : prevBreachKind,
  };
  const view = deriveStalkerView(next);
  return {
    ok: true,
    next,
    view,
    status: view.status,
    expectedNext: view.expectedNext,
    isTerminal: view.isTerminal,
  };
}

/** 死线时钟算子便捷入口：在 d_t <= occurredAt 时翻为 expired 并永久锁死 breachedAt。 */
export function expireStalker(
  current: StalkerGuardTuple,
  occurredAt: string,
  ballWith?: StalkerBallHolder,
): AdvanceStalkerResult {
  return advanceStalker(current, {
    to: "expired",
    direction: "clock",
    occurredAt,
    ...(ballWith === undefined ? {} : { ballWith }),
  });
}

/** 顺序执行一组步进序列（如两步过闸收口），任一步被矩阵或守卫拦截立即中止。 */
export function applyStalkerSteps(
  initial: StalkerGuardTuple | null,
  steps: readonly AdvanceStalkerInput[],
): AdvanceStalkerResult {
  let cursor = initial;
  let lastResult: AdvanceStalkerResult | undefined;
  for (const step of steps) {
    const res = advanceStalker(cursor, step);
    if (!res.ok) return res;
    cursor = res.next;
    lastResult = res;
  }
  if (lastResult !== undefined) return lastResult;
  if (cursor === null) {
    return {
      ok: false,
      code: "stalker_illegal_transition",
      message: "空步进序列无法在未开卷状态上执行",
      expectedNext: [...STALKER_INITIAL_STATES],
    };
  }
  const view = deriveStalkerView(cursor);
  return {
    ok: true,
    next: cursor,
    view,
    status: view.status,
    expectedNext: view.expectedNext,
    isTerminal: view.isTerminal,
  };
}
