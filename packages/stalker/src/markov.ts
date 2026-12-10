import { getStalkerStateIndex } from "./matrix.ts";
import {
  STALKER_TRANSIENT_STATES,
  type StalkerMatrixState,
  type StalkerTransientState,
} from "./types.ts";

/**
 * 吸收马尔可夫可预测性纯数学函数 computeMarkovAbsorptionMetrics
 * （2026-12-10 T-0119，设计 3A §1.5）。
 *
 * 将 6 个在途态 T = [Op, Qu, Rq, Dr, Pl, Rp] 视为瞬态，将 [Dc, Ex] 视为吸收边界，
 * 通过 6×6 列主元（partial pivoting）高斯-约旦消元求解：
 *   N = (I_6 - Q)^(-1),  t = N * 1_6,  B = N * R
 * 空样本或奇异纯内环安全回退 computable: false，绝不产出 NaN / Infinity。
 */

const TRANSIENT_SIZE = 6;
const MATRIX_SIZE = 8;
const PIVOT_EPSILON = 1e-9;

export interface MarkovTransitionSample {
  from: StalkerMatrixState;
  to: StalkerMatrixState;
  count?: number | undefined;
}

export interface MarkovStateAbsorption {
  declareProbability: number;
  expiredProbability: number;
  observedSamples: number;
}

export interface MarkovMetricsComputable {
  computable: true;
  reason: null;
  sampleSize: number;
  fundamentalMatrix: readonly (readonly number[])[];
  expectedStepsByState: Record<StalkerTransientState, number>;
  absorptionByState: Record<StalkerTransientState, MarkovStateAbsorption>;
  transitionCounts8x8: readonly (readonly number[])[];
}

export interface MarkovMetricsUncomputable {
  computable: false;
  reason: "empty_samples" | "singular_matrix";
  sampleSize: number;
  fundamentalMatrix: null;
  expectedStepsByState: null;
  absorptionByState: null;
  transitionCounts8x8: readonly (readonly number[])[];
}

export type MarkovAbsorptionMetrics = MarkovMetricsComputable | MarkovMetricsUncomputable;

function clampProbability(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** 6×6 列主元高斯-约旦求逆，奇异时返回 null。 */
function invert6x6(matrix: readonly (readonly number[])[]): number[][] | null {
  const aug: number[][] = Array.from({ length: TRANSIENT_SIZE }, (_, r) => {
    const srcRow = matrix[r] ?? [];
    return Array.from({ length: TRANSIENT_SIZE * 2 }, (__, c) => {
      if (c < TRANSIENT_SIZE) return srcRow[c] ?? 0;
      return c - TRANSIENT_SIZE === r ? 1 : 0;
    });
  });

  for (let col = 0; col < TRANSIENT_SIZE; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(aug[col]?.[col] ?? 0);
    for (let r = col + 1; r < TRANSIENT_SIZE; r++) {
      const candidate = Math.abs(aug[r]?.[col] ?? 0);
      if (candidate > maxAbs) {
        maxAbs = candidate;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < PIVOT_EPSILON) return null;

    if (pivotRow !== col) {
      const rowCol = aug[col];
      const rowPivot = aug[pivotRow];
      if (rowCol === undefined || rowPivot === undefined) return null;
      aug[col] = rowPivot;
      aug[pivotRow] = rowCol;
    }

    const activeRow = aug[col];
    const pivot = activeRow?.[col] ?? 0;
    if (activeRow === undefined || Math.abs(pivot) < PIVOT_EPSILON) return null;

    for (let c = 0; c < TRANSIENT_SIZE * 2; c++) {
      activeRow[c] = (activeRow[c] ?? 0) / pivot;
    }

    for (let r = 0; r < TRANSIENT_SIZE; r++) {
      if (r === col) continue;
      const targetRow = aug[r];
      if (targetRow === undefined) return null;
      const factor = targetRow[col] ?? 0;
      if (factor === 0) continue;
      for (let c = 0; c < TRANSIENT_SIZE * 2; c++) {
        targetRow[c] = (targetRow[c] ?? 0) - factor * (activeRow[c] ?? 0);
      }
    }
  }

  const inverse: number[][] = [];
  for (let r = 0; r < TRANSIENT_SIZE; r++) {
    const slice = (aug[r] ?? []).slice(TRANSIENT_SIZE, TRANSIENT_SIZE * 2);
    if (slice.length !== TRANSIENT_SIZE || slice.some((v) => !Number.isFinite(v))) return null;
    inverse.push(slice);
  }
  return inverse;
}

export function computeMarkovAbsorptionMetrics(
  transitions: ReadonlyArray<MarkovTransitionSample>,
): MarkovAbsorptionMetrics {
  const counts8x8: number[][] = Array.from({ length: MATRIX_SIZE }, () =>
    Array.from({ length: MATRIX_SIZE }, () => 0),
  );

  let sampleSize = 0;
  for (const item of transitions) {
    const weight = item.count ?? 1;
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const i = getStalkerStateIndex(item.from);
    const j = getStalkerStateIndex(item.to);
    const row = counts8x8[i];
    if (row === undefined) continue;
    row[j] = (row[j] ?? 0) + weight;
    // 吸收马尔可夫首次到达分析仅聚合从 6 个瞬态出发的样本，忽略进入 Ex 后的救援边
    if (i < TRANSIENT_SIZE) {
      sampleSize += weight;
    }
  }

  if (sampleSize === 0) {
    return {
      computable: false,
      reason: "empty_samples",
      sampleSize: 0,
      fundamentalMatrix: null,
      expectedStepsByState: null,
      absorptionByState: null,
      transitionCounts8x8: counts8x8,
    };
  }

  const rowSums: number[] = Array.from({ length: TRANSIENT_SIZE }, () => 0);
  const iMinusQ: number[][] = Array.from({ length: TRANSIENT_SIZE }, (_, i) =>
    Array.from({ length: TRANSIENT_SIZE }, (__, j) => (i === j ? 1 : 0)),
  );
  const rMatrix: Array<[number, number]> = Array.from({ length: TRANSIENT_SIZE }, () => [0, 0]);

  for (let i = 0; i < TRANSIENT_SIZE; i++) {
    const countRow = counts8x8[i] ?? [];
    let n = 0;
    for (let j = 0; j < MATRIX_SIZE; j++) n += countRow[j] ?? 0;
    rowSums[i] = n;
    if (n <= 0) continue;

    const lhsRow = iMinusQ[i];
    if (lhsRow !== undefined) {
      for (let j = 0; j < TRANSIENT_SIZE; j++) {
        const qij = (countRow[j] ?? 0) / n;
        lhsRow[j] = (i === j ? 1 : 0) - qij;
      }
    }
    rMatrix[i] = [(countRow[6] ?? 0) / n, (countRow[7] ?? 0) / n];
  }

  const fundamental = invert6x6(iMinusQ);
  if (fundamental === null) {
    return {
      computable: false,
      reason: "singular_matrix",
      sampleSize,
      fundamentalMatrix: null,
      expectedStepsByState: null,
      absorptionByState: null,
      transitionCounts8x8: counts8x8,
    };
  }

  const expectedSteps = {} as Record<StalkerTransientState, number>;
  const absorption = {} as Record<StalkerTransientState, MarkovStateAbsorption>;

  for (let i = 0; i < TRANSIENT_SIZE; i++) {
    const state = STALKER_TRANSIENT_STATES[i];
    const nRow = fundamental[i];
    if (state === undefined || nRow === undefined) continue;
    let steps = 0;
    let bDeclare = 0;
    let bExpired = 0;
    for (let j = 0; j < TRANSIENT_SIZE; j++) {
      const nij = nRow[j] ?? 0;
      const rRow = rMatrix[j] ?? [0, 0];
      steps += nij;
      bDeclare += nij * rRow[0];
      bExpired += nij * rRow[1];
    }
    if (!Number.isFinite(steps) || !Number.isFinite(bDeclare) || !Number.isFinite(bExpired)) {
      return {
        computable: false,
        reason: "singular_matrix",
        sampleSize,
        fundamentalMatrix: null,
        expectedStepsByState: null,
        absorptionByState: null,
        transitionCounts8x8: counts8x8,
      };
    }
    expectedSteps[state] = Math.max(0, steps);
    absorption[state] = {
      declareProbability: clampProbability(bDeclare),
      expiredProbability: clampProbability(bExpired),
      observedSamples: rowSums[i] ?? 0,
    };
  }

  return {
    computable: true,
    reason: null,
    sampleSize,
    fundamentalMatrix: fundamental,
    expectedStepsByState: expectedSteps,
    absorptionByState: absorption,
    transitionCounts8x8: counts8x8,
  };
}
