import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import {
  STALKER_STATE_LABELS,
  STALKER_TRANSIENT_STATES,
  type StalkerDirection,
  type StalkerMarkovMetrics,
  type StalkerMatrixState,
  type StalkerTransientState,
} from "./stalker.ts";

/**
 * 文献馆内层 8×8 言行步轨迹还原与吸收马尔可夫 N=(I-Q)^(-1) 期望剩余步数配对纯函数
 * （2026-12-12 T-0126，设计 §1.7 & §5.1，遵循 ADR-0006 决定 6 页面层组合）。
 */

type CaseEntryRecord = NonNullable<
  paths["/api/v1/literature/cases/{caseId}"]["get"]["responses"][200]
>["content"]["application/json"]["entries"][number];

export interface SpeechActTraceStep {
  id: CaseEntryRecord["id"];
  fromState: StalkerMatrixState | null;
  toState: StalkerMatrixState;
  stateLabel: string;
  direction: StalkerDirection;
  directionSymbol: string;
  occurredAt: string;
  queryStreak: number | null;
  hopCount: number | null;
}

export type SpeechActMarkovPrediction =
  | { kind: "no_trace"; hint: string }
  | {
      kind: "transient_ready";
      expectedRemainingSteps: string;
      declareRate: string;
      expiredRate: string;
      sampleSize: number;
    }
  | { kind: "transient_accumulating"; hint: string }
  | { kind: "declared_closed"; summary: string; baselineComparison: string | null }
  | { kind: "expired_boundary"; summary: string };

export interface CaseSpeechActTraceView {
  steps: readonly SpeechActTraceStep[];
  initialOriginLabel: string;
  currentState: StalkerMatrixState | null;
  currentStateLabel: string | null;
  currentStateTone: StatusTone;
  queryStreak: number;
  hopCount: number;
  prediction: SpeechActMarkovPrediction;
}

const DIRECTION_SYMBOLS: Readonly<Record<StalkerDirection, string>> = {
  up: "↑",
  peer: "↔",
  down: "↓",
  clock: "时钟",
};

function isMatrixState(v: unknown): v is StalkerMatrixState {
  return typeof v === "string" && Object.hasOwn(STALKER_STATE_LABELS, v);
}

function isDirection(v: unknown): v is StalkerDirection {
  return typeof v === "string" && Object.hasOwn(DIRECTION_SYMBOLS, v);
}

function isTransient(v: StalkerMatrixState): v is StalkerTransientState {
  return (STALKER_TRANSIENT_STATES as readonly string[]).includes(v);
}

function stateBadgeTone(state: StalkerMatrixState | null): StatusTone {
  if (state === "pledge" || state === "declare") return "ok";
  if (state === "query" || state === "request") return "warn";
  if (state === "expired") return "fail";
  return "neutral";
}

export function extractCaseSpeechActTrace(
  entries: ReadonlyArray<Pick<CaseEntryRecord, "id" | "eventType" | "occurredAt" | "attributes">>,
  markovMetrics: StalkerMarkovMetrics | undefined,
): CaseSpeechActTraceView {
  const ordered = entries
    .filter((e) => e.eventType === "stalker.item.stepped" || e.eventType === "stalker.item.overdue")
    .map((entry, idx) => ({ entry, idx, ts: Date.parse(entry.occurredAt) }))
    .sort((a, b) =>
      Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx,
    );

  const steps: SpeechActTraceStep[] = [];
  for (const { entry } of ordered) {
    const attrs = entry.attributes;
    const toState = isMatrixState(attrs.toState)
      ? attrs.toState
      : entry.eventType === "stalker.item.overdue"
        ? "expired"
        : null;
    if (toState === null) continue;
    const prev = steps[steps.length - 1];
    if (prev?.toState === "expired" && toState === "expired") continue;
    const direction: StalkerDirection = isDirection(attrs.direction)
      ? attrs.direction
      : entry.eventType === "stalker.item.overdue"
        ? "clock"
        : "peer";
    steps.push({
      id: entry.id,
      fromState: isMatrixState(attrs.fromState) ? attrs.fromState : null,
      toState,
      stateLabel: STALKER_STATE_LABELS[toState],
      direction,
      directionSymbol: DIRECTION_SYMBOLS[direction],
      occurredAt: entry.occurredAt,
      queryStreak: typeof attrs.queryStreak === "number" ? attrs.queryStreak : null,
      hopCount: typeof attrs.hopCount === "number" ? attrs.hopCount : null,
    });
  }

  const first = steps[0];
  const last = steps[steps.length - 1];
  if (first === undefined || last === undefined) {
    return {
      steps: [],
      initialOriginLabel: "开卷",
      currentState: null,
      currentStateLabel: null,
      currentStateTone: "neutral",
      queryStreak: 0,
      hopCount: 0,
      prediction: {
        kind: "no_trace",
        hint: "当前案卷尚无 8×8 言行步推进记录（仅归档原始领域信号或外部遥测）。",
      },
    };
  }

  let latestHop = 0;
  for (const s of steps) {
    if (s.hopCount !== null) latestHop = s.hopCount;
  }
  const currentState = last.toState;
  const initialOriginLabel =
    first.fromState !== null ? STALKER_STATE_LABELS[first.fromState] : "开卷";

  let prediction: SpeechActMarkovPrediction;
  if (currentState === "declare") {
    const startState = first.fromState ?? first.toState;
    const baseExp =
      isTransient(startState) &&
      markovMetrics?.computable === true &&
      markovMetrics.expectedStepsByState !== null
        ? markovMetrics.expectedStepsByState[startState]
        : null;
    const actualSteps = first.fromState === null ? Math.max(1, steps.length - 1) : steps.length;
    prediction = {
      kind: "declared_closed",
      summary: "已宣告封存（剩余 0.0 步）",
      baselineComparison:
        baseExp !== null && Number.isFinite(baseExp)
          ? `同初态（${STALKER_STATE_LABELS[startState]}）基线期望 ${baseExp.toFixed(1)} 步，实际经历 ${String(actualSteps)} 步`
          : null,
    };
  } else if (currentState === "expired") {
    prediction = {
      kind: "expired_boundary",
      summary: "超期违约边界态（待权威向下指令或宣告收口）",
    };
  } else if (
    isTransient(currentState) &&
    markovMetrics?.computable === true &&
    markovMetrics.expectedStepsByState !== null &&
    markovMetrics.absorptionByState !== null
  ) {
    const exp = markovMetrics.expectedStepsByState[currentState];
    const abs = markovMetrics.absorptionByState[currentState];
    prediction = {
      kind: "transient_ready",
      expectedRemainingSteps: (Number.isFinite(exp) ? exp : 0).toFixed(1),
      declareRate: `${((Number.isFinite(abs.declareProbability) ? abs.declareProbability : 0) * 100).toFixed(1)}%`,
      expiredRate: `${((Number.isFinite(abs.expiredProbability) ? abs.expiredProbability : 0) * 100).toFixed(1)}%`,
      sampleSize: markovMetrics.sampleSize,
    };
  } else {
    prediction = {
      kind: "transient_accumulating",
      hint:
        markovMetrics?.reason === "singular_matrix"
          ? `马尔可夫样本积累中（已记录 ${String(markovMetrics.sampleSize)} 步在途轨迹，待出现闭合吸收样本后自动生成期望剩余步数）。`
          : "马尔可夫样本积累中（待产生跨态转移与结案样本后自动生成期望剩余步数与按期办结率）。",
    };
  }

  return {
    steps,
    initialOriginLabel,
    currentState,
    currentStateLabel: STALKER_STATE_LABELS[currentState],
    currentStateTone: stateBadgeTone(currentState),
    queryStreak: last.queryStreak ?? 0,
    hopCount: latestHop,
    prediction,
  };
}
