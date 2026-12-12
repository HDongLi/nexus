import {
  LITERATURE_INTENT_GENRES,
  isIntentGenre,
  validateBusinessDomain,
  type IntentGenre,
} from "./taxonomy.ts";

/**
 * 文献馆 5×5 实证意图相变矩阵与跨工程多业务域数组去重合并纯函数核
 * （2026-12-12 T-0136，设计 §4.1–§4.3，零 SQL 依赖）。
 */

export const MAX_CASE_BUSINESS_DOMAINS = 12 as const;

export interface PhaseTransitionCountPair {
  readonly originIntent: string;
  readonly intentGenre: string;
  readonly count: number;
}

export interface LiteraturePhaseMatrix {
  genres: IntentGenre[];
  counts5x5: number[][];
  probabilities5x5: number[][];
  escalatedCases: number;
}

const GENRE_INDEX: Readonly<Record<IntentGenre, number>> = {
  creation: 0,
  evolution: 1,
  remediation: 2,
  incident: 3,
  governance: 4,
};

function createZero5x5(): number[][] {
  return Array.from({ length: LITERATURE_INTENT_GENRES.length }, () => [0, 0, 0, 0, 0]);
}

export function emptyLiteraturePhaseMatrix(): LiteraturePhaseMatrix {
  return {
    genres: [...LITERATURE_INTENT_GENRES],
    counts5x5: createZero5x5(),
    probabilities5x5: createZero5x5(),
    escalatedCases: 0,
  };
}

/**
 * 由 `(origin_intent, intent_genre, count)` 聚合对计算 5×5 实证意图相变频次与行归一化条件概率矩阵。
 * - 行索引对应建卷首帧 `origin_intent`，列索引对应当前生效 `intent_genre`；
 * - 空行条件概率全 0，非空行保留 4 位小数；
 * - `escalatedCases` 统计所有 `origin_intent !== intent_genre` 的非对角线相变总卷数。
 */
export function computeLiteraturePhaseMatrix(
  rows: readonly PhaseTransitionCountPair[],
): LiteraturePhaseMatrix {
  const counts5x5 = createZero5x5();
  let escalatedCases = 0;

  for (const row of rows) {
    if (!isIntentGenre(row.originIntent) || !isIntentGenre(row.intentGenre)) continue;
    const count = Math.max(0, Math.trunc(Number(row.count) || 0));
    if (count === 0) continue;
    const r = GENRE_INDEX[row.originIntent];
    const c = GENRE_INDEX[row.intentGenre];
    counts5x5[r]![c]! += count;
    if (r !== c) {
      escalatedCases += count;
    }
  }

  const probabilities5x5 = counts5x5.map((rowCounts) => {
    const rowSum = rowCounts.reduce((acc, v) => acc + v, 0);
    if (rowSum <= 0) return [0, 0, 0, 0, 0];
    return rowCounts.map((v) => Math.round((v / rowSum) * 10_000) / 10_000);
  });

  return {
    genres: [...LITERATURE_INTENT_GENRES],
    counts5x5,
    probabilities5x5,
    escalatedCases,
  };
}

function appendValidDomain(target: string[], seen: Set<string>, candidate: unknown): void {
  if (target.length >= MAX_CASE_BUSINESS_DOMAINS) return;
  if (typeof candidate !== "string") return;
  const checked = validateBusinessDomain(candidate);
  if (!checked.ok || checked.value === "" || seen.has(checked.value)) return;
  seen.add(checked.value);
  target.push(checked.value);
}

/** 规范化并去重 `business_domains` 数组（确保非空主 `primaryDomain` 若存在则包含在内，最多 12 项）。 */
export function normalizeBusinessDomains(
  rawDomains: unknown,
  primaryDomain?: string,
  options?: { primaryFirst?: boolean },
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  if (options?.primaryFirst === true && primaryDomain !== undefined) {
    appendValidDomain(out, seen, primaryDomain);
  }
  if (Array.isArray(rawDomains)) {
    for (const item of rawDomains) {
      appendValidDomain(out, seen, item);
    }
  }
  if (options?.primaryFirst !== true && primaryDomain !== undefined) {
    appendValidDomain(out, seen, primaryDomain);
  }
  return out;
}

export interface MergeCaseDomainsInput {
  readonly existingPrimary: string;
  readonly existingDomains: unknown;
  readonly existingProjectId: string | null;
  readonly taxonomyOverridden: boolean;
  readonly incomingProjectId: string | null;
  readonly highConfidenceDomain: string;
  readonly fallbackDomain: string;
}

/**
 * 事件归卷时确定性维护主 `business_domain` 与多域数组 `business_domains`（2026-12-12 T-0136，设计 §4.1）：
 * - 主 `business_domain` 保持首个已确定域或人工校准主域，100% 兼容旧调用方；
 * - 当跨工程关联或显式高置信业务域携入新域 `d !== ""` 时，按首次出现顺序去重并入 `business_domains`。
 */
export function mergeCaseDomainsOnEntry(input: MergeCaseDomainsInput): {
  businessDomain: string;
  businessDomains: string[];
} {
  if (input.taxonomyOverridden && input.existingPrimary === "") {
    return { businessDomain: "", businessDomains: [] };
  }

  let nextPrimary: string;
  if (input.taxonomyOverridden) {
    nextPrimary = input.existingPrimary;
  } else if (input.existingPrimary === "") {
    nextPrimary =
      input.highConfidenceDomain !== "" ? input.highConfidenceDomain : input.fallbackDomain;
  } else if (
    input.existingProjectId === null &&
    input.incomingProjectId !== null &&
    input.highConfidenceDomain !== ""
  ) {
    nextPrimary = input.highConfidenceDomain;
  } else {
    nextPrimary = input.existingPrimary;
  }

  const isCrossProject =
    input.incomingProjectId !== null &&
    input.existingProjectId !== null &&
    input.incomingProjectId !== input.existingProjectId;

  let candidateToMerge = "";
  if (input.highConfidenceDomain !== "") {
    candidateToMerge = input.highConfidenceDomain;
  } else if (!input.taxonomyOverridden && input.existingPrimary === "") {
    candidateToMerge = input.fallbackDomain;
  } else if (isCrossProject) {
    candidateToMerge = input.fallbackDomain;
  }

  const out: string[] = [];
  const seen = new Set<string>();
  appendValidDomain(out, seen, nextPrimary);
  for (const d of normalizeBusinessDomains(input.existingDomains, input.existingPrimary)) {
    appendValidDomain(out, seen, d);
  }
  appendValidDomain(out, seen, candidateToMerge);

  return { businessDomain: nextPrimary, businessDomains: out };
}

/**
 * 管理员 `PATCH .../taxonomy` 校准时合并多业务域数组：
 * - 若显式清空为 `""`（未归域），同步清空 `businessDomains` 为 `[]`；
 * - 若校准为具体主域 `d`，将 `d` 置于 `businessDomains[0]` 并保留其余已关联跨工程域。
 */
export function mergeCalibratedBusinessDomains(
  existingDomains: unknown,
  calibratedDomain: string | undefined,
  currentPrimary: string,
): { businessDomain: string; businessDomains: string[] } {
  const nextPrimary = calibratedDomain ?? currentPrimary;
  if (nextPrimary === "") {
    return { businessDomain: "", businessDomains: [] };
  }
  const base = normalizeBusinessDomains(existingDomains, currentPrimary);
  return {
    businessDomain: nextPrimary,
    businessDomains: normalizeBusinessDomains(base, nextPrimary, { primaryFirst: true }),
  };
}
