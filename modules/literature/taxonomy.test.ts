import { describe, expect, it } from "vitest";
import {
  CASE_PHASE_TRANSITIONED,
  CASE_TAXONOMY_UPDATED,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  LITERATURE_OBJECT_TYPES,
  MAX_CASE_BUSINESS_DOMAINS,
  classifyCaseIntentGenre,
  classifyCausalLayer,
  computeLiteraturePhaseMatrix,
  deriveCaseBusinessDomain,
  extractCaseObjectsFromEvent,
  extractCaseObjectsFromIngest,
  mergeCalibratedBusinessDomains,
  mergeCaseDomainsOnEntry,
  resolveEventProjectId,
  updateLiteratureCaseTaxonomyRequest,
  validateBusinessDomain,
  type IntentGenre,
} from "./index.ts";

/**
 * 文献馆三层同心圆事项分类、5×5 实证相变矩阵与企业本体十类锚点纯函数单元测试
 * （2026-12-11 T-0125，2026-12-12 T-0136 扩展相变双轨、多业务域数组与 mcp_server/skill/agent_role 提取）：
 * 仅经 ./index.ts 唯一出口表驱动核验全部纯逻辑。
 */

const PROJ_SALES = "60000000-0000-4000-8000-000000000001";
const PROJ_FINANCE = "60000000-0000-4000-8000-000000000002";

describe("三层同心圆纯函数核（多业务职能域 × 5×5 相变矩阵 × 企业本体十类锚点对象）", () => {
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

  it("classifyCaseIntentGenre 表驱动覆盖 7 级匹配顺位、单调升格偏序格、校准锁与 L2 相变因果层", () => {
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
      ["evolution", false, "literature", CASE_PHASE_TRANSITIONED, {}, null, "evolution"],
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
    expect(classifyCausalLayer(CASE_PHASE_TRANSITIONED, "literature")).toBe("L2_judgment");
  });

  it("computeLiteraturePhaseMatrix 与多业务域数组合并纯函数精确覆盖 5×5 行归一化、跨工程去重与 12 项上限", () => {
    const emptyMat = computeLiteraturePhaseMatrix([]);
    expect(emptyMat.genres).toEqual([
      "creation",
      "evolution",
      "remediation",
      "incident",
      "governance",
    ]);
    expect(emptyMat.escalatedCases).toBe(0);
    expect(emptyMat.probabilities5x5.flat().every((p) => p === 0)).toBe(true);

    const mat = computeLiteraturePhaseMatrix([
      { originIntent: "creation", intentGenre: "creation", count: 2 },
      { originIntent: "creation", intentGenre: "incident", count: 1 },
      { originIntent: "evolution", intentGenre: "evolution", count: 5 },
      { originIntent: "evolution", intentGenre: "remediation", count: 2 },
      { originIntent: "evolution", intentGenre: "incident", count: 1 },
      { originIntent: "governance", intentGenre: "governance", count: 4 },
    ]);
    expect(mat.escalatedCases).toBe(4);
    expect(mat.counts5x5[0]).toEqual([2, 0, 0, 1, 0]);
    expect(mat.probabilities5x5[0]).toEqual([0.6667, 0, 0, 0.3333, 0]);
    expect(mat.counts5x5[1]).toEqual([0, 5, 2, 1, 0]);
    expect(mat.probabilities5x5[1]).toEqual([0, 0.625, 0.25, 0.125, 0]);
    expect(mat.probabilities5x5[2]).toEqual([0, 0, 0, 0, 0]);

    const crossMerged = mergeCaseDomainsOnEntry({
      existingPrimary: "销售与合同",
      existingDomains: ["销售与合同"],
      existingProjectId: PROJ_SALES,
      taxonomyOverridden: false,
      incomingProjectId: PROJ_FINANCE,
      highConfidenceDomain: "财务与人力",
      fallbackDomain: "产品与研发",
    });
    expect(crossMerged).toEqual({
      businessDomain: "销售与合同",
      businessDomains: ["销售与合同", "财务与人力"],
    });

    const calibrated = mergeCalibratedBusinessDomains(
      ["销售与合同", "财务与人力"],
      "法务与合规",
      "销售与合同",
    );
    expect(calibrated).toEqual({
      businessDomain: "法务与合规",
      businessDomains: ["法务与合规", "销售与合同", "财务与人力"],
    });
    expect(mergeCalibratedBusinessDomains(["销售与合同", "财务与人力"], "", "销售与合同")).toEqual({
      businessDomain: "",
      businessDomains: [],
    });

    const many = Array.from({ length: 16 }, (_, i) => `域-${String(i + 1)}`);
    expect(mergeCalibratedBusinessDomains(many, "主域", "旧域").businessDomains).toHaveLength(
      MAX_CASE_BUSINESS_DOMAINS,
    );
  });

  it("企业本体十类多锚点对象提取覆盖既有 7 类与新增 mcp_server / skill / agent_role（零误标 host）", () => {
    expect(LITERATURE_OBJECT_TYPES).toEqual([
      "project",
      "host",
      "release",
      "feedback",
      "sandbox",
      "ai_route",
      "mcp_server",
      "skill",
      "agent_role",
      "external",
    ]);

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
    const mcpServerId = "70000000-0000-4000-8000-000000000004";
    const skillId = "70000000-0000-4000-8000-000000000005";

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

    expect(
      extractCaseObjectsFromEvent({
        source: "mcp-gateway",
        type: "mcp-gateway.project.server.upserted",
        payload: { projectId: PROJ_SALES, serverId: mcpServerId, slug: "erp-ledger" },
      }),
    ).toEqual([
      { objectType: "project", objectId: PROJ_SALES, label: "erp-ledger" },
      { objectType: "mcp_server", objectId: mcpServerId, label: "erp-ledger" },
    ]);

    expect(
      extractCaseObjectsFromEvent({
        source: "mcp-gateway",
        type: "mcp-gateway.catalog.skill.upserted",
        payload: { skillId, slug: "contract-audit" },
      }),
    ).toEqual([{ objectType: "skill", objectId: skillId, label: "contract-audit" }]);

    expect(
      extractCaseObjectsFromEvent({
        source: "agent-topology",
        type: "agent-topology.task.dispatched",
        payload: {
          projectId: PROJ_SALES,
          fromNodeId: "func:triage-lead",
          toNodeId: `project:${PROJ_FINANCE}`,
        },
      }),
    ).toEqual([
      { objectType: "project", objectId: PROJ_SALES, label: "" },
      { objectType: "agent_role", objectId: "func:triage-lead", label: "" },
      { objectType: "project", objectId: PROJ_FINANCE, label: "" },
    ]);

    const ingestObjs = extractCaseObjectsFromIngest({
      resolvedProjectId: PROJ_SALES,
      projectSlug: "sales-hub",
      hostNode: "edge-node-01",
      explicitObjects: [
        { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" },
        { objectType: "agent_role", objectId: "func:contract-reviewer", label: "合同审阅岗" },
        { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
      ],
    });
    expect(ingestObjs).toEqual([
      { objectType: "project", objectId: PROJ_SALES, label: "sales-hub" },
      { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" },
      { objectType: "agent_role", objectId: "func:contract-reviewer", label: "合同审阅岗" },
      { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
    ]);
  });
});
