import { describe, expect, it } from "vitest";
import { EMPTY_TOPOLOGY_NODE_DRAFT, parseTopologyNodeDraft } from "./agent-topology-failure.ts";
import { formatResponseSlaSeconds, resolveInheritedDispatchSla } from "./agent-topology.ts";
import {
  buildGuardrailRuleModePatch,
  extractApprovalMcpToolTarget,
  extractGuardrailRuleMode,
} from "./cybernetics-guardrail.ts";
import type { CyberneticsRule } from "./cybernetics.ts";
import {
  EMPTY_LITERATURE_FILTER,
  buildLiteratureCasesQuery,
  formatIntentPhaseTransition,
  hasActiveLiteratureFilter,
  parseLiteratureSearch,
  resolveCaseBusinessDomains,
} from "./literature.ts";
import { parseSkillDraft } from "./mcp-gateway.ts";
import {
  stalkerBallKindBadgeOf,
  stalkerBreachKindBadgeOf,
  stalkerExecutionStageBadgeOf,
} from "./stalker.ts";

const ISO = "2026-12-12T10:00:00.000Z";

describe("Wave 7 五页联动纯函数单测（T-0138）", () => {
  it("Stalker DEMO 责任角色、正交执行阶段与两类道义违约二分徽标准确", () => {
    expect(stalkerBallKindBadgeOf("system_admin")).toEqual({ tone: "warn", label: "系统管理员" });
    expect(stalkerBallKindBadgeOf("project_admin")).toEqual({ tone: "warn", label: "工程管理员" });
    expect(stalkerBallKindBadgeOf("agent_role")).toEqual({ tone: "ok", label: "代理角色" });
    expect(stalkerBallKindBadgeOf("submitter")).toEqual({ tone: "neutral", label: "提单人" });
    expect(stalkerBallKindBadgeOf("none")).toEqual({ tone: "neutral", label: "球权归零" });

    expect(stalkerExecutionStageBadgeOf("idle")).toEqual({ tone: "neutral", label: "空闲" });
    expect(stalkerExecutionStageBadgeOf("queued")).toEqual({ tone: "warn", label: "队列待派" });
    expect(stalkerExecutionStageBadgeOf("in_sandbox")).toEqual({
      tone: "ok",
      label: "沙盒执行中",
    });
    expect(stalkerExecutionStageBadgeOf("awaiting_child")).toEqual({
      tone: "warn",
      label: "挂起等子单",
    });

    expect(stalkerBreachKindBadgeOf("unaccepted_timeout")).toEqual({
      tone: "fail",
      label: "未接单超时",
    });
    expect(stalkerBreachKindBadgeOf("pledge_breach")).toEqual({
      tone: "fail",
      label: "承诺后违约",
    });
    expect(stalkerBreachKindBadgeOf(null)).toBeNull();
  });

  it("Literature 支持 objectUri 检索穿透、多业务域去重与相变文案", () => {
    expect(
      parseLiteratureSearch({ objectUri: "nx://project/11111111-1111-4111-8111-111111111111" }),
    ).toEqual({
      objectUri: "nx://project/11111111-1111-4111-8111-111111111111",
    });
    expect(parseLiteratureSearch({ objectUri: "not-a-uri" })).toEqual({});

    const withUri = {
      ...EMPTY_LITERATURE_FILTER,
      objectUri: "nx://mcp_server/srv-1",
    };
    expect(hasActiveLiteratureFilter(withUri)).toBe(true);
    expect(buildLiteratureCasesQuery(withUri)).toEqual({
      limit: 50,
      objectUri: "nx://mcp_server/srv-1",
    });

    expect(
      resolveCaseBusinessDomains({
        businessDomain: "产品与研发",
        businessDomains: ["销售与合同", "产品与研发", "销售与合同"],
      }),
    ).toEqual(["销售与合同", "产品与研发"]);
    expect(formatIntentPhaseTransition("evolution", "evolution")).toBeNull();
    expect(formatIntentPhaseTransition("evolution", "incident")).toBe("演进 → 应急");
  });

  it("MCP Gateway Skill 草稿支持透传 mutability 与 targetObjectTypes 去重", () => {
    const res = parseSkillDraft({
      slug: "ledger-ops",
      title: "账本写入规约",
      description: "高危操作",
      contentMarkdown: "# Guarded",
      enabled: true,
      mutability: "critical_write",
      targetObjectTypes: ["project", "external", "project"],
    });
    expect(res).toEqual({
      ok: true,
      value: {
        slug: "ledger-ops",
        title: "账本写入规约",
        description: "高危操作",
        contentMarkdown: "# Guarded",
        enabled: true,
        mutability: "critical_write",
        targetObjectTypes: ["project", "external"],
      },
    });
  });

  it("Agent Topology 岗位接球 SLA 校验与未填死线继承推导准确", () => {
    expect(formatResponseSlaSeconds(600)).toBe("600 秒（10 分钟）");
    expect(
      parseTopologyNodeDraft({
        ...EMPTY_TOPOLOGY_NODE_DRAFT,
        name: "值班总控",
        responseSlaSecondsText: "30",
      }),
    ).toMatchObject({ ok: false });

    const valid = parseTopologyNodeDraft({
      ...EMPTY_TOPOLOGY_NODE_DRAFT,
      name: "值班总控",
      responseSlaSecondsText: "600",
    });
    expect(valid).toMatchObject({ ok: true, value: { responseSlaSeconds: 600 } });

    const sla = resolveInheritedDispatchSla(
      [
        {
          nodeId: "func:lead",
          kind: "functional",
          name: "研发主管",
          functionalRole: "domain_lead",
          swimlane: "mid_domain",
          domainCategory: "产品与研发",
          charterPrompt: "",
          inheritedSkills: [],
          hostProjectId: null,
          responseSlaSeconds: 600,
          enabled: true,
          sortOrder: 0,
          level: 1,
          createdById: null,
          createdAt: ISO,
          updatedAt: ISO,
        },
        {
          nodeId: "project:p1",
          kind: "project",
          projectId: "p1",
          slug: "p1",
          name: "测试工程",
          avatar: "",
          swimlane: "bottom_project",
          domainCategory: "产品与研发",
          enabled: true,
          level: 2,
          openQueueCount: 0,
          activeStalkerCount: 0,
          pendingBallCount: 0,
          overdueCount: 0,
          createdAt: ISO,
          updatedAt: ISO,
        },
      ],
      [
        {
          id: "e1",
          fromNodeId: "func:lead",
          toNodeId: "project:p1",
          edgeKind: "supervises",
          label: "",
          createdById: null,
          createdAt: ISO,
        },
      ],
      "project:p1",
    );
    expect(sla).toEqual({
      seconds: 600,
      sourceName: "研发主管",
      inheritedFromSupervisor: true,
    });
  });

  it("Cybernetics MCP 护栏确认单提取与规则模式切换补丁构造准确", () => {
    const target = extractApprovalMcpToolTarget(
      {
        projectId: "11111111-1111-4111-8111-111111111111",
        serverSlug: "ledger-srv",
        toolName: "ledger-srv__write_entry",
        rawToolName: "write_entry",
        mutability: "critical_write",
        targetObjectTypes: ["project", "external"],
        tokenPrefix: "nxgw_abcd",
        grantTtlSeconds: 3600,
      },
      "fallback",
      null,
    );
    expect(target.mutabilityLabel).toBe("高危关键写");
    expect(target.targetObjectLabels).toEqual(["工程", "外部实体"]);
    expect(target.grantTtlLabel).toBe("3600 秒（1 小时）");

    const sampleRule: CyberneticsRule = {
      id: "rule-critical-mcp-write-guard",
      name: "高危护栏",
      description: "desc",
      enabled: true,
      triggerKind: "mcp-gateway.tools.call",
      actionKind: "allow_critical_mcp_tool",
      requireApproval: true,
      approvalLocked: false,
      cooldownSeconds: 0,
      maxHops: 3,
      config: {
        targetMutabilities: ["critical_write"],
        mode: "require_approval",
        grantTtlSeconds: 3600,
      },
      version: 1,
      updatedById: null,
      createdAt: ISO,
      updatedAt: ISO,
    };
    expect(extractGuardrailRuleMode(sampleRule)).toBe("require_approval");
    expect(buildGuardrailRuleModePatch(sampleRule, "deny")).toEqual({
      requireApproval: false,
      config: { targetMutabilities: ["critical_write"], mode: "deny", grantTtlSeconds: 3600 },
    });
  });
});
