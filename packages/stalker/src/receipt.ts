import type { AdvanceStalkerInput } from "./matrix.ts";
import {
  STALKER_QUERY_STREAK_LIMIT,
  TERMINAL_BALL_HOLDER,
  type StalkerBallHolder,
  type StalkerGuardTuple,
  type StalkerMatrixState,
  type StalkerReceiptPayload,
  type StalkerResolution,
} from "./types.ts";

/**
 * 6 键完工回执融合、通用两步过闸收口引理与外部遥测投射纯函数
 * （2026-12-10 T-0119，设计 3A §1.2、§1.4）。
 *
 * 2026-12-12 T-0135：回执把球交回工程管理员时，执行管道一并归 idle（球权与执行阶段正交，设计 §3.1）。
 *
 * 严格遵守 8×8 矩阵零元红线 A[Pl,Dc]=0 与 A[Qu,Dc]=0：
 * 凡无改码轻案自动结案，或在 Qu/Pl 态遭遇权威强制收口 / 监控恢复绿灯，
 * 均按法定两步序列 x_t → Rp → Dc 过闸封存，零矩阵死角。
 */

const FOLLOW_UP_DEADLINE_MS = 24 * 60 * 60 * 1000;
const HOST_OUTAGE_DEADLINE_MS = 15 * 60 * 1000;
const SERVICE_OUTAGE_DEADLINE_MS = 30 * 60 * 1000;

function addDeadlineIso(occurredAt: string | undefined, deltaMs: number): string | null {
  if (occurredAt === undefined) return null;
  const baseMs = Date.parse(occurredAt);
  if (!Number.isFinite(baseMs)) return null;
  return new Date(baseMs + deltaMs).toISOString();
}

function extractStateAndStreak(
  current: StalkerMatrixState | StalkerGuardTuple,
  explicitQueryStreak?: number,
): { state: StalkerMatrixState; queryStreak: number } {
  if (typeof current === "string") {
    return { state: current, queryStreak: explicitQueryStreak ?? 0 };
  }
  return { state: current.state, queryStreak: current.queryStreak };
}

/**
 * 通用两步过闸收口纯函数（覆盖全部非 Dc 在途态，设计 3A §1.4 第 2 条）：
 * - Op(0)、Rq(2)、Dr(3)、Rp(5)、Ex(7) 满足 A[x_t, Dc] = 1 → 单步 declare(down, gateVerified: true)
 * - Qu(1)、Pl(4) 满足 A[x_t, Dc] = 0 且 A[x_t, Rp] = 1, A[Rp, Dc] = 1 → 两步 report(peer) + declare(down)
 * - 已处于 Dc(6) → 空序列 []（幂等不重发）
 */
export function deriveClosureSteps(
  currentState: StalkerMatrixState | StalkerGuardTuple,
  resolution: StalkerResolution = "completed",
  occurredAt?: string,
): AdvanceStalkerInput[] {
  const { state } = extractStateAndStreak(currentState);
  if (state === "declare") return [];

  const timeField = occurredAt === undefined ? {} : { occurredAt };
  const declareStep: AdvanceStalkerInput = {
    to: "declare",
    direction: "down",
    gateVerified: true,
    resolution,
    ballWith: TERMINAL_BALL_HOLDER,
    deadlineAt: null,
    ...timeField,
  };

  if (state === "query" || state === "pledge") {
    const reportStep: AdvanceStalkerInput = {
      to: "report",
      direction: "peer",
      reportOutcome: resolution === "completed" ? "done" : "failed",
      executionStage: "idle",
      ...timeField,
    };
    return [reportStep, declareStep];
  }
  return [declareStep];
}

/** 兼容完整 6 键回执对象与 sessions.receipt.recorded 脱敏事件载荷的最小输入形状。 */
export interface StalkerReceiptLike {
  status: StalkerReceiptPayload["status"];
  asks?: StalkerReceiptPayload["asks"] | undefined;
  asksCount?: number | undefined;
  report?: string | undefined;
}

export interface DeriveStepsFromReceiptParams {
  currentState: StalkerMatrixState | StalkerGuardTuple;
  receipt: StalkerReceiptLike;
  hasCodeSandbox: boolean;
  projectId?: string | null | undefined;
  occurredAt?: string | undefined;
  queryStreak?: number | undefined;
  followUpDeadlineAt?: string | null | undefined;
}

/**
 * 6 键完工回执到 8×8 矩阵步进序列的确定性推导（设计 3A §1.4 第 1 条）：
 * - blocked + asks > 0（或连问已满 k_t >= 2）→ 单步 request(up)，球切 project_admin
 * - blocked + asks === 0 且 k_t < 2 → 单步 query(up)，球切 project_admin
 * - failed → 单步 report(up, failed)，状态 blocked，球切 project_admin
 * - done + hasCodeSandbox === true → 单步 report(up, done)，状态 open，球切 project_admin 待预览合入
 * - done + hasCodeSandbox === false → 两步原子序列 report(up) + declare(down, gateVerified: true, completed)
 */
export function deriveStepsFromReceipt(
  params: DeriveStepsFromReceiptParams,
): AdvanceStalkerInput[] {
  const { state, queryStreak } = extractStateAndStreak(params.currentState, params.queryStreak);
  if (state === "declare") return [];

  const projectAdminBall: StalkerBallHolder = {
    kind: "project_admin",
    targetId: params.projectId ?? null,
    label: "工程管理员",
  };
  const deadlineAt =
    params.followUpDeadlineAt !== undefined
      ? params.followUpDeadlineAt
      : addDeadlineIso(params.occurredAt, FOLLOW_UP_DEADLINE_MS);
  const timeField = params.occurredAt === undefined ? {} : { occurredAt: params.occurredAt };

  if (params.receipt.status === "blocked") {
    const asksCount =
      params.receipt.asks !== undefined
        ? params.receipt.asks.length
        : (params.receipt.asksCount ?? 0);
    const target: StalkerMatrixState =
      asksCount > 0 || queryStreak >= STALKER_QUERY_STREAK_LIMIT ? "request" : "query";
    return [
      {
        to: target,
        direction: "up",
        ballWith: projectAdminBall,
        executionStage: "idle",
        deadlineAt,
        ...timeField,
      },
    ];
  }

  if (params.receipt.status === "failed") {
    return [
      {
        to: "report",
        direction: "up",
        reportOutcome: "failed",
        ballWith: projectAdminBall,
        executionStage: "idle",
        deadlineAt,
        ...timeField,
      },
    ];
  }

  // status === "done"
  if (params.hasCodeSandbox) {
    return [
      {
        to: "report",
        direction: "up",
        reportOutcome: "done",
        ballWith: projectAdminBall,
        executionStage: "idle",
        deadlineAt,
        ...timeField,
      },
    ];
  }

  // 无改码纯诊断轻案：若当前已在 report 则直接过闸 declare，否则按法定两步 → Rp → Dc 收口
  const declareStep: AdvanceStalkerInput = {
    to: "declare",
    direction: "down",
    gateVerified: true,
    resolution: "completed",
    ballWith: TERMINAL_BALL_HOLDER,
    deadlineAt: null,
    ...timeField,
  };
  if (state === "report") {
    return [declareStep];
  }
  return [
    {
      to: "report",
      direction: "up",
      reportOutcome: "done",
      ballWith: projectAdminBall,
      executionStage: "idle",
      ...timeField,
    },
    declareStep,
  ];
}

export type StalkerTelemetryKind =
  | "kuma.host.down"
  | "kuma.service.down"
  | "kuma.host.recovered"
  | "kuma.service.recovered";

export interface DeriveStepsFromTelemetryParams {
  currentState: StalkerMatrixState | StalkerGuardTuple | null;
  kind: StalkerTelemetryKind;
  projectId?: string | null | undefined;
  occurredAt?: string | undefined;
}

/** 外部探针/监控遥测信号在协议边缘的八态基投射（设计 3A §1.2 注、§3.2）。 */
export function deriveStepsFromTelemetry(
  params: DeriveStepsFromTelemetryParams,
): AdvanceStalkerInput[] {
  const timeField = params.occurredAt === undefined ? {} : { occurredAt: params.occurredAt };
  if (params.kind === "kuma.host.recovered" || params.kind === "kuma.service.recovered") {
    if (params.currentState === null) return [];
    return deriveClosureSteps(params.currentState, "completed", params.occurredAt);
  }

  // 掉线开卷：若已在途则幂等不重复开卷
  if (params.currentState !== null) return [];

  if (params.kind === "kuma.host.down") {
    return [
      {
        to: "opinion",
        direction: "peer",
        ballWith: { kind: "system_admin", targetId: null, label: "系统管理员" },
        deadlineAt: addDeadlineIso(params.occurredAt, HOST_OUTAGE_DEADLINE_MS),
        ...timeField,
      },
    ];
  }

  return [
    {
      to: "opinion",
      direction: "peer",
      ballWith: {
        kind: "project_admin",
        targetId: params.projectId ?? null,
        label: "工程管理员",
      },
      deadlineAt: addDeadlineIso(params.occurredAt, SERVICE_OUTAGE_DEADLINE_MS),
      ...timeField,
    },
  ];
}
