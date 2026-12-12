import { describe, expect, it } from "vitest";
import {
  CASE_TAXONOMY_UPDATED,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  classifyCaseIntentGenre,
  classifyCausalLayer,
  deriveCaseBusinessDomain,
  extractCaseObjectsFromEvent,
  extractCaseObjectsFromIngest,
  resolveEventProjectId,
  updateLiteratureCaseTaxonomyRequest,
  validateBusinessDomain,
  type IntentGenre,
} from "./index.ts";

/**
 * 文献馆三层同心圆事项分类纯函数单元测试（2026-12-11 T-0125，设计 §3.1–§3.3）：
 * 仅经 ./index.ts 唯一出口表驱动核验业务职能域校验与三级推导、五大变更意图题材偏序升格、
 * OCEL 2.0 七类多锚点对象提取及请求 Schema 精细校验。
 */

const PROJ_SALES = "60000000-0000-4000-8000-000000000001";

describe("三层同心圆纯函数核（业务职能域 × 五大变更意图题材 × OCEL 2.0 七类多锚点对象）", () => {
  it("validateBusinessDomain 与 deriveCaseBusinessDomain 严格遵循控制字符红线、32 码点与三级推导", () => {
    expect(LITERATURE_BUSINESS_DOMAIN_PRESETS).toEqual([
      "产品与研发",
      "销售与合同",
      "生产与质量",
      "财务与人力",
      "运营与通用",
    ]);
    expect(validateBusinessDomain("  销售与合同  ")).toEqual({ ok: true, value: "销售与合同" });
    expect(validateBusinessDomain("   ")).toEqual({ ok: true, value: "" });
    expect(validateBusinessDomain("🚀".repeat(32))).toEqual({ ok: true, value: "🚀".repeat(32) });
    expect(validateBusinessDomain("汉".repeat(33)).ok).toBe(false);
    for (const bad of ["销售\n合同", "销售\r合同", "销售\t合同", "销售\u0000", "销售\u2028"]) {
      expect(validateBusinessDomain(bad).ok, JSON.stringify(bad)).toBe(false);
    }

    expect(
      deriveCaseBusinessDomain({
        explicitDomain: "  法务与合规  ",
        inheritedProjectDomain: "销售与合同",
        source: "sessions",
        eventType: "sessions.sandbox.created",
        projectId: PROJ_SALES,
      }),
    ).toEqual({
      highConfidenceDomain: "法务与合规",
      fallbackDomain: "产品与研发",
      initialDomain: "法务与合规",
    });

    expect(
      deriveCaseBusinessDomain({
        inheritedProjectDomain: "财务与人力",
        source: "feedback",
        eventType: "feedback.item.created",
        projectId: PROJ_SALES,
      }).initialDomain,
    ).toBe("财务与人力");

    for (const [src, typ, expected] of [
      ["inspection", "inspection.model.flagged", "生产与质量"],
      ["deploy", "deploy.auto.blocked", "生产与质量"],
      ["sessions", "sessions.sandbox.merged", "产品与研发"],
      ["stalker", "stalker.item.stepped", ""],
      ["kuma-bridge", "kuma.service.down", "运营与通用"],
    ] as const) {
      expect(
        deriveCaseBusinessDomain({ source: src, eventType: typ, projectId: null }).initialDomain,
      ).toBe(expected);
    }
  });

  it("classifyCaseIntentGenre 表驱动覆盖 7 级匹配顺位、单调升格偏序格与人工校准锁", () => {
    const rows: Array<
      [
        IntentGenre | null,
        boolean,
        string,
        string,
        Partial<Parameters<typeof classifyCaseIntentGenre>[0]>,
        IntentGenre | null,
        IntentGenre,
      ]
    > = [
      [
        null,
        false,
        "kuma-bridge",
        "kuma.service.down",
        { explicitGenre: "governance" },
        "governance",
        "governance",
      ],
      ["evolution", false, "deploy", "deploy.release.failed", {}, "incident", "incident"],
      [
        "creation",
        false,
        "ai-gateway",
        "ai-gateway.health.changed",
        { payload: { to: "degraded" } },
        "incident",
        "incident",
      ],
      [
        "evolution",
        false,
        "cybernetics",
        "cybernetics.approval.decided",
        {},
        "governance",
        "governance",
      ],
      [null, false, "feedback", "feedback.item.created", {}, "remediation", "remediation"],
      ["remediation", false, "sessions", "sessions.sandbox.merged", {}, "evolution", "remediation"],
      [
        "evolution",
        false,
        "stalker",
        "stalker.item.overdue",
        { severity: "critical" },
        "remediation",
        "remediation",
      ],
      [null, false, "projects", "projects.project.created", {}, "creation", "creation"],
      ["creation", false, "stalker", "stalker.item.stepped", {}, null, "creation"],
      [
        "evolution",
        false,
        "edge-probe",
        "custom.metric.warn",
        { severity: "warn" },
        "remediation",
        "remediation",
      ],
      [
        "creation",
        true,
        "kuma-bridge",
        "kuma.host.down",
        { severity: "critical" },
        null,
        "creation",
      ],
    ];
    for (const [currentGenre, taxonomyOverridden, source, eventType, extra, cand, next] of rows) {
      const r = classifyCaseIntentGenre({
        currentGenre,
        taxonomyOverridden,
        source,
        eventType,
        ...extra,
      });
      expect([r.candidate, r.nextGenre], eventType).toEqual([cand, next]);
    }

    expect(updateLiteratureCaseTaxonomyRequest.safeParse({}).success).toBe(false);
    expect(updateLiteratureCaseTaxonomyRequest.safeParse({ businessDomain: "" }).success).toBe(
      true,
    );
    expect(updateLiteratureCaseTaxonomyRequest.safeParse({ intentGenre: "incident" }).success).toBe(
      true,
    );
    expect(classifyCausalLayer(CASE_TAXONOMY_UPDATED, "literature")).toBe("L3_decision");
  });

  it("OCEL 2.0 七类多锚点对象提取与 projects UUID subject 兜底", () => {
    const projOnlyEvent = {
      source: "projects",
      type: "projects.project.created",
      subject: PROJ_SALES,
      payload: { slug: "sales-hub" },
    };
    expect(resolveEventProjectId(projOnlyEvent)).toBe(PROJ_SALES);
    expect(extractCaseObjectsFromEvent(projOnlyEvent)).toEqual([
      { objectType: "project", objectId: PROJ_SALES, label: "sales-hub" },
    ]);

    const releaseId = "70000000-0000-4000-8000-000000000001";
    const feedbackId = "70000000-0000-4000-8000-000000000002";
    const sandboxId = "70000000-0000-4000-8000-000000000003";
    const multiObjects = extractCaseObjectsFromEvent({
      source: "cybernetics",
      type: "cybernetics.route.applied",
      subject: releaseId,
      payload: {
        projectId: PROJ_SALES,
        projectSlug: "sales-hub",
        targetNode: "edge-node-01",
        releaseId,
        commit: "a1b2c3d4e5f6",
        feedbackItemId: feedbackId,
        sandboxId,
        branch: "sb/fix-contract",
        capability: "chat.general",
        model: "qwen-max",
        objects: [{ objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" }],
      },
    });
    expect(multiObjects).toEqual([
      { objectType: "project", objectId: PROJ_SALES, label: "sales-hub" },
      { objectType: "host", objectId: "edge-node-01", label: "" },
      { objectType: "release", objectId: releaseId, label: "a1b2c3d" },
      { objectType: "feedback", objectId: feedbackId, label: "" },
      { objectType: "sandbox", objectId: sandboxId, label: "sb/fix-contract" },
      { objectType: "ai_route", objectId: "edge-node-01:chat.general", label: "qwen-max" },
      { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
    ]);

    const ingestObjs = extractCaseObjectsFromIngest({
      resolvedProjectId: PROJ_SALES,
      projectSlug: "sales-hub",
      hostNode: "edge-node-01",
      explicitObjects: [
        { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" },
        { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
      ],
    });
    expect(ingestObjs).toEqual([
      { objectType: "project", objectId: PROJ_SALES, label: "sales-hub" },
      { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" },
      { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
    ]);
  });
});
