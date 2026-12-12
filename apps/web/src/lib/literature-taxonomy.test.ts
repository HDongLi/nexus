import { describe, expect, it } from "vitest";
import {
  EMPTY_LITERATURE_FILTER,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
  buildBusinessDomainFacetItems,
  buildLiteratureCasesQuery,
  extractCaseSpeechActTrace,
  formatActiveObjectAnchorSummary,
  formatBusinessDomainLabel,
  formatCaseObjectChipText,
  hasActiveLiteratureFilter,
  intentGenreBadgeOf,
  literatureCasesKey,
  mergeLiteratureSearchIntoFilter,
  parseLiteratureSearch,
  taxonomyOriginBadgeOf,
  validateBusinessDomainInput,
} from "./literature.ts";
import type { StalkerMarkovMetrics } from "./stalker.ts";

const abs = (declareProbability: number) => ({
  declareProbability,
  expiredProbability: Number((1 - declareProbability).toFixed(2)),
  observedSamples: 3,
});

const READY_MARKOV: StalkerMarkovMetrics = {
  computable: true,
  reason: null,
  sampleSize: 18,
  fundamentalMatrix: [],
  expectedStepsByState: {
    opinion: 2.0,
    query: 2.4,
    request: 1.7,
    directive: 2.1,
    pledge: 1.5,
    report: 1.0,
  },
  absorptionByState: {
    opinion: abs(0.9),
    query: abs(0.85),
    request: abs(0.88),
    directive: abs(0.92),
    pledge: abs(0.95),
    report: abs(1.0),
  },
  transitionCounts8x8: [],
};

const mkEntry = (
  id: number,
  eventType: string,
  minute: string,
  attributes: Record<string, unknown>,
) => ({
  id,
  eventType,
  occurredAt: `2026-12-12T00:${minute}:00.000Z`,
  attributes,
});

describe("literature-taxonomy 三层同心圆分类与 OCEL 多锚点纯逻辑（T-0126）", () => {
  it("企业五大业务职能域校验、分面排序、五大意图题材四色徽标与 OCEL 七类锚点格式化", () => {
    expect(LITERATURE_BUSINESS_DOMAIN_PRESETS).toEqual([
      "产品与研发",
      "销售与合同",
      "生产与质量",
      "财务与人力",
      "运营与通用",
    ]);
    expect(validateBusinessDomainInput("  法务与合规  ")).toEqual({
      ok: true,
      value: "法务与合规",
    });
    expect(validateBusinessDomainInput("   ")).toEqual({ ok: true, value: "" });
    expect(validateBusinessDomainInput("域".repeat(32)).ok).toBe(true);
    expect(validateBusinessDomainInput("域".repeat(33))).toEqual({
      ok: false,
      error: "业务职能域最多 32 个码点",
    });
    expect(validateBusinessDomainInput("销售\n合同")).toEqual({
      ok: false,
      error: "业务职能域不能包含控制字符或换行",
    });
    expect(formatBusinessDomainLabel("")).toBe("未归域");
    expect(formatBusinessDomainLabel("销售与合同")).toBe("销售与合同");

    const chips = buildBusinessDomainFacetItems(
      {
        totalCases: 9,
        byBusinessDomain: [
          { businessDomain: "产品与研发", count: 4 },
          { businessDomain: "销售与合同", count: 2 },
          { businessDomain: "生产与质量", count: 0 },
          { businessDomain: "财务与人力", count: 0 },
          { businessDomain: "运营与通用", count: 1 },
          { businessDomain: "法务与合规", count: 1 },
          { businessDomain: "", count: 1 },
        ],
        byIntentGenre: { creation: 1, evolution: 4, remediation: 2, incident: 1, governance: 1 },
        byVerdict: { untagged: 7, valid: 1, false_positive: 1 },
        byObjectType: {
          project: 6,
          host: 2,
          release: 0,
          feedback: 2,
          sandbox: 1,
          ai_route: 0,
          mcp_server: 1,
          skill: 1,
          agent_role: 1,
          external: 2,
        },
        phaseMatrix: {
          genres: ["creation", "evolution", "remediation", "incident", "governance"],
          counts5x5: [
            [1, 0, 0, 0, 0],
            [0, 4, 1, 1, 0],
            [0, 0, 1, 0, 0],
            [0, 0, 0, 0, 0],
            [0, 0, 0, 0, 1],
          ],
          probabilities5x5: [
            [1, 0, 0, 0, 0],
            [0, 0.6667, 0.1667, 0.1667, 0],
            [0, 0, 1, 0, 0],
            [0, 0, 0, 0, 0],
            [0, 0, 0, 0, 1],
          ],
          escalatedCases: 2,
        },
      },
      "供应链协同",
    );
    expect(chips.map((c) => [c.label, c.filterValue, c.count])).toEqual([
      ["全部业务域", "", 9],
      ["产品与研发", "产品与研发", 4],
      ["销售与合同", "销售与合同", 2],
      ["生产与质量", "生产与质量", 0],
      ["财务与人力", "财务与人力", 0],
      ["运营与通用", "运营与通用", 1],
      ["法务与合规", "法务与合规", 1],
      ["供应链协同", "供应链协同", 0],
      ["未归域", UNCLASSIFIED_BUSINESS_DOMAIN_FILTER, 1],
    ]);

    expect(intentGenreBadgeOf("incident")).toEqual({ tone: "fail", label: "应急" });
    expect(intentGenreBadgeOf("remediation")).toEqual({ tone: "warn", label: "纠偏" });
    expect(intentGenreBadgeOf("creation")).toEqual({ tone: "ok", label: "创设" });
    expect(intentGenreBadgeOf("governance")).toEqual({ tone: "neutral", label: "治理" });
    expect(intentGenreBadgeOf("evolution")).toEqual({ tone: "neutral", label: "演进" });
    expect(taxonomyOriginBadgeOf(false)).toEqual({ tone: "neutral", label: "自动推导" });
    expect(taxonomyOriginBadgeOf(true)).toEqual({ tone: "ok", label: "人工已校准" });

    const contractObj = {
      objectType: "external" as const,
      objectId: "CTR-2026-089",
      label: "年度销售主合同",
    };
    expect(formatCaseObjectChipText(contractObj, undefined, "compact")).toBe(
      "外部标识 · 年度销售主合同",
    );
    expect(formatCaseObjectChipText(contractObj, undefined, "full")).toBe(
      "外部标识 · 年度销售主合同（CTR-2026-089）",
    );
    expect(
      formatCaseObjectChipText(
        { objectType: "feedback", objectId: "33333333-3333-4333-8333-333333333333", label: "" },
        undefined,
        "full",
      ),
    ).toBe("意见单 · 33333333");
    expect(
      formatActiveObjectAnchorSummary({
        objectType: "external",
        objectId: "CTR-2026-089",
        objectLabel: "年度销售主合同",
      }),
    ).toBe("外部标识 · 年度销售主合同（CTR-2026-089）");
  });

  it("检索参数拼装同时兼容旧 5 键入参与新增三层分面 / OCEL 对象过滤", () => {
    expect(
      parseLiteratureSearch({
        q: " 合同 ",
        tab: "why",
        businessDomain: " 销售与合同 ",
        intentGenre: "governance",
        objectType: "external",
        objectId: " CTR-2026-089 ",
      }),
    ).toEqual({
      q: "合同",
      tab: "why",
      businessDomain: "销售与合同",
      intentGenre: "governance",
      objectType: "external",
      objectId: "CTR-2026-089",
    });

    const merged = mergeLiteratureSearchIntoFilter(EMPTY_LITERATURE_FILTER, {
      businessDomain: UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
      intentGenre: "incident",
      objectType: "host",
      objectId: "edge-node-01",
    });
    expect(hasActiveLiteratureFilter(merged)).toBe(true);
    expect(buildLiteratureCasesQuery(merged)).toEqual({
      limit: 50,
      businessDomain: UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
      intentGenre: "incident",
      objectType: "host",
      objectId: "edge-node-01",
    });
    expect(literatureCasesKey(merged)).toContain(UNCLASSIFIED_BUSINESS_DOMAIN_FILTER);
  });

  it("extractCaseSpeechActTrace 还原 8×8 言行步序列并配对吸收马尔可夫期望剩余步数与四种边界回退", () => {
    const noTrace = extractCaseSpeechActTrace(
      [mkEntry(1, "kuma.service.down", "00", {})],
      READY_MARKOV,
    );
    expect(noTrace.steps).toHaveLength(0);
    expect(noTrace.prediction.kind).toBe("no_trace");

    const transientEntries = [
      mkEntry(12, "stalker.item.stepped", "02", {
        fromState: "pledge",
        toState: "request",
        direction: "up",
        queryStreak: 0,
        hopCount: 1,
      }),
      mkEntry(11, "stalker.item.stepped", "01", {
        fromState: null,
        toState: "pledge",
        direction: "peer",
        queryStreak: 0,
        hopCount: 0,
      }),
    ];
    const readyTrace = extractCaseSpeechActTrace(transientEntries, READY_MARKOV);
    expect(readyTrace.steps.map((s) => `${s.stateLabel}(${s.directionSymbol})`)).toEqual([
      "承诺(↔)",
      "请示(↑)",
    ]);
    expect(readyTrace.hopCount).toBe(1);
    expect(readyTrace.prediction).toEqual({
      kind: "transient_ready",
      expectedRemainingSteps: "1.7",
      declareRate: "88.0%",
      expiredRate: "12.0%",
      sampleSize: 18,
    });

    const coldTrace = extractCaseSpeechActTrace(transientEntries, {
      computable: false,
      reason: "empty_samples",
      sampleSize: 0,
      fundamentalMatrix: null,
      expectedStepsByState: null,
      absorptionByState: null,
      transitionCounts8x8: [],
    });
    expect(coldTrace.prediction.kind).toBe("transient_accumulating");

    const closedTrace = extractCaseSpeechActTrace(
      [
        mkEntry(21, "stalker.item.stepped", "10", {
          fromState: null,
          toState: "opinion",
          direction: "peer",
        }),
        mkEntry(22, "stalker.item.stepped", "11", {
          fromState: "opinion",
          toState: "report",
          direction: "up",
        }),
        mkEntry(23, "stalker.item.stepped", "12", {
          fromState: "report",
          toState: "declare",
          direction: "down",
        }),
      ],
      READY_MARKOV,
    );
    expect(closedTrace.prediction).toEqual({
      kind: "declared_closed",
      summary: "已宣告封存（剩余 0.0 步）",
      baselineComparison: "同初态（意见）基线期望 2.0 步，实际经历 2 步",
    });

    const expiredTrace = extractCaseSpeechActTrace(
      [
        mkEntry(31, "stalker.item.stepped", "20", {
          fromState: null,
          toState: "pledge",
          direction: "peer",
        }),
        mkEntry(32, "stalker.item.stepped", "25", {
          fromState: "pledge",
          toState: "expired",
          direction: "clock",
        }),
        mkEntry(33, "stalker.item.overdue", "25", { toState: "expired", direction: "clock" }),
      ],
      READY_MARKOV,
    );
    expect(expiredTrace.steps).toHaveLength(2);
    expect(expiredTrace.prediction).toEqual({
      kind: "expired_boundary",
      summary: "超期违约边界态（待权威向下指令或宣告收口）",
    });
  });
});
