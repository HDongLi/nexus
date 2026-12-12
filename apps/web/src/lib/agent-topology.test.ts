import { describe, expect, it } from "vitest";
import {
  EMPTY_TOPOLOGY_NODE_DRAFT,
  explainTopologyFailure,
  parseSkillInput,
  parseTopologyNodeDraft,
} from "./agent-topology-failure.ts";
import {
  buildCompactTopologyTree,
  collectHighlightedEdgeIds,
  computeNodeRelationCounts,
  formatNodeRelationSummary,
  groupNodesBySwimlane,
  parseAgentTopologySearch,
  previewEdgeGuard,
  resolveDispatchLink,
  type FunctionalTopologyNode,
  type ProjectTopologyNode,
  type TopologyEdge,
  type TopologyNode,
} from "./agent-topology.ts";

const ISO = "2026-12-11T10:00:00.000Z";

function makeFunc(
  id: string,
  name: string,
  functionalRole: FunctionalTopologyNode["functionalRole"],
  extra: Partial<FunctionalTopologyNode> = {},
): FunctionalTopologyNode {
  return {
    nodeId: `func:${id}`,
    kind: "functional",
    name,
    functionalRole,
    swimlane: functionalRole === "domain_lead" ? "mid_domain" : "top_global",
    domainCategory: "",
    charterPrompt: "",
    inheritedSkills: [],
    hostProjectId: null,
    responseSlaSeconds: null,
    enabled: true,
    sortOrder: 0,
    level: 1,
    createdById: null,
    createdAt: ISO,
    updatedAt: ISO,
    ...extra,
  };
}

function makeProj(
  projectId: string,
  name: string,
  domainCategory = "",
  extra: Partial<ProjectTopologyNode> = {},
): ProjectTopologyNode {
  return {
    nodeId: `project:${projectId}`,
    kind: "project",
    projectId,
    slug: name,
    name,
    avatar: "",
    swimlane: "bottom_project",
    domainCategory,
    enabled: true,
    level: 1,
    openQueueCount: 0,
    activeStalkerCount: 0,
    pendingBallCount: 0,
    overdueCount: 0,
    createdAt: ISO,
    updatedAt: ISO,
    ...extra,
  };
}

function makeEdge(
  id: string,
  fromNodeId: string,
  toNodeId: string,
  edgeKind: TopologyEdge["edgeKind"],
): TopologyEdge {
  return { id, fromNodeId, toNodeId, edgeKind, label: "", createdById: null, createdAt: ISO };
}

describe("组织拓扑前端纯逻辑：三层泳道分组、客户端即时 DAG 守卫与言行方向推导（T-0130）", () => {
  it("解析 ?project 查询参数并按三层泳道及五大价值链预设顺序分组在册工程", () => {
    expect(parseAgentTopologySearch({ project: "  proj-1  " })).toEqual({ project: "proj-1" });
    expect(parseAgentTopologySearch({ project: "   " })).toEqual({});
    expect(parseAgentTopologySearch({})).toEqual({});

    const nodes: TopologyNode[] = [
      makeFunc("t1", "跨工程分诊台", "triage"),
      makeFunc("e1", "全局总控", "executive"),
      makeFunc("d1", "研发域主管", "domain_lead", { domainCategory: "产品与研发" }),
      makeProj("p-uncat", "内部小工具", ""),
      makeProj("p-custom", "专项合规平台", "政企专项"),
      makeProj("p-sales", "合同台账", "销售与合同"),
      makeProj("p-rd", "证书签章", "产品与研发"),
    ];

    const grouped = groupNodesBySwimlane(nodes);
    expect(grouped.topGlobal.map((n) => n.name)).toEqual(["全局总控", "跨工程分诊台"]);
    expect(grouped.midDomain.map((n) => n.name)).toEqual(["研发域主管"]);
    expect(grouped.bottomProjectGroups.map((g) => g.label)).toEqual([
      "产品与研发",
      "销售与合同",
      "政企专项",
      "未分组工程",
    ]);
  });

  it("previewEdgeGuard 即时拦截自环、工程作管辖源、双工程私连、重边、纵横冲突、有向环路与超 4 层上限", () => {
    const exec = makeFunc("1", "全局总控", "executive");
    const lead = makeFunc("2", "研发域主管", "domain_lead");
    const sec = makeFunc("3", "安全合规审查", "security_reviewer");
    const ops = makeFunc("4", "可用性巡检", "ops_inspector");
    const p1 = makeProj("p1", "签章工程");
    const p2 = makeProj("p2", "账务工程");
    const nodes: TopologyNode[] = [exec, lead, sec, ops, p1, p2];

    const edges: TopologyEdge[] = [
      makeEdge("e1", exec.nodeId, lead.nodeId, "supervises"),
      makeEdge("e2", lead.nodeId, sec.nodeId, "supervises"),
      makeEdge("e3", ops.nodeId, p1.nodeId, "collaborates"),
    ];

    expect(
      previewEdgeGuard(nodes, edges, {
        fromNodeId: exec.nodeId,
        toNodeId: exec.nodeId,
        edgeKind: "supervises",
      }),
    ).toMatchObject({ ok: false, code: "topology_self_loop_forbidden" });

    expect(
      previewEdgeGuard(nodes, edges, {
        fromNodeId: p1.nodeId,
        toNodeId: lead.nodeId,
        edgeKind: "supervises",
      }),
    ).toMatchObject({ ok: false, code: "topology_project_cannot_supervise" });

    expect(
      previewEdgeGuard(nodes, edges, {
        fromNodeId: p1.nodeId,
        toNodeId: p2.nodeId,
        edgeKind: "collaborates",
      }),
    ).toMatchObject({ ok: false, code: "topology_invalid_collaboration_endpoints" });

    expect(
      previewEdgeGuard(nodes, edges, {
        fromNodeId: p1.nodeId,
        toNodeId: ops.nodeId,
        edgeKind: "collaborates",
      }),
    ).toMatchObject({ ok: false, code: "topology_edge_duplicate" });

    expect(
      previewEdgeGuard(nodes, edges, {
        fromNodeId: exec.nodeId,
        toNodeId: sec.nodeId,
        edgeKind: "collaborates",
      }),
    ).toMatchObject({ ok: false, code: "topology_relation_conflict" });

    expect(
      previewEdgeGuard(nodes, edges, {
        fromNodeId: ops.nodeId,
        toNodeId: p1.nodeId,
        edgeKind: "supervises",
      }),
    ).toMatchObject({ ok: false, code: "topology_relation_conflict" });

    const cycle = previewEdgeGuard(nodes, edges, {
      fromNodeId: sec.nodeId,
      toNodeId: exec.nodeId,
      edgeKind: "supervises",
    });
    expect(cycle).toMatchObject({
      ok: false,
      code: "topology_cycle_detected",
      cyclePath: [sec.nodeId, exec.nodeId, lead.nodeId, sec.nodeId],
      detail: "将形成管辖环路：安全合规审查 → 全局总控 → 研发域主管 → 安全合规审查",
    });

    // L1 exec -> L2 lead -> L3 sec -> L4 ops 允许（4 层节点）
    const l4Ok = previewEdgeGuard(nodes, edges, {
      fromNodeId: sec.nodeId,
      toNodeId: ops.nodeId,
      edgeKind: "supervises",
    });
    expect(l4Ok).toEqual({ ok: true, maxNodeDepth: 4 });

    // 再接第 5 层 ops -> p2 立即拦截（L5/4）
    const edges4 = [...edges, makeEdge("e4", sec.nodeId, ops.nodeId, "supervises")];
    const l5Block = previewEdgeGuard(nodes, edges4, {
      fromNodeId: ops.nodeId,
      toNodeId: p2.nodeId,
      edgeKind: "supervises",
    });
    expect(l5Block).toMatchObject({
      ok: false,
      code: "topology_max_depth_exceeded",
      attemptedNodeDepth: 5,
    });
  });

  it("推导派单方向与合法言行步、计算关系计数、关联边高亮与紧凑层级树", () => {
    const exec = makeFunc("1", "全局总控", "executive");
    const lead = makeFunc("2", "研发域主管", "domain_lead");
    const triage = makeFunc("3", "分诊台", "triage");
    const p1 = makeProj("p1", "签章工程");
    const pFree = makeProj("p2", "独立工程");
    const nodes: TopologyNode[] = [exec, lead, triage, p1, pFree];
    const edges: TopologyEdge[] = [
      makeEdge("e-sup-1", exec.nodeId, lead.nodeId, "supervises"),
      makeEdge("e-sup-2", lead.nodeId, p1.nodeId, "supervises"),
      makeEdge("e-col-1", triage.nodeId, p1.nodeId, "collaborates"),
    ];

    expect(resolveDispatchLink(edges, lead.nodeId, p1.nodeId)).toMatchObject({
      direction: "down",
      allowedSpeechActs: ["directive", "query", "opinion"],
    });
    expect(resolveDispatchLink(edges, p1.nodeId, lead.nodeId)).toMatchObject({
      direction: "up",
      allowedSpeechActs: ["request", "report", "query", "opinion", "pledge"],
    });
    expect(resolveDispatchLink(edges, p1.nodeId, triage.nodeId)).toMatchObject({
      direction: "peer",
      allowedSpeechActs: ["query", "opinion", "pledge", "report"],
    });
    expect(resolveDispatchLink(edges, exec.nodeId, p1.nodeId)).toBeNull();

    const counts = computeNodeRelationCounts(nodes, edges);
    expect(formatNodeRelationSummary(counts.get(p1.nodeId))).toBe("上级 1 · 下辖 0 · 协同 1");
    expect([...collectHighlightedEdgeIds(p1.nodeId, edges)].sort()).toEqual([
      "e-col-1",
      "e-sup-1",
      "e-sup-2",
    ]);

    const tree = buildCompactTopologyTree(nodes, edges);
    expect(tree.roots.map((r) => r.node.name)).toEqual(["全局总控", "分诊台"]);
    expect(tree.roots[0]?.children[0]?.children[0]?.node.name).toBe("签章工程");
    expect(tree.standaloneProjects.map((p) => p.name)).toEqual(["独立工程"]);
  });

  it("解析职能节点表单草稿并把后端 409 cyclePath 翻译为可读节点名路径", () => {
    expect(parseSkillInput("audit-trail, contract-first，audit-trail\ndeep-module")).toEqual([
      "audit-trail",
      "contract-first",
      "deep-module",
    ]);
    expect(parseTopologyNodeDraft(EMPTY_TOPOLOGY_NODE_DRAFT)).toMatchObject({ ok: false });
    const parsed = parseTopologyNodeDraft({
      ...EMPTY_TOPOLOGY_NODE_DRAFT,
      name: "  全局总控  ",
      skillsText: "contract-first, audit-trail",
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { name: "全局总控", inheritedSkills: ["contract-first", "audit-trail"] },
    });

    const explained = explainTopologyFailure(
      {
        status: 409,
        code: "topology_cycle_detected",
        message: "cycle",
        requestId: "req-cyc-1",
      },
      { cyclePath: ["func:a", "func:b", "func:a"] } as never,
      new Map([
        ["func:a", "总控"],
        ["func:b", "主管"],
      ]),
    );
    expect(explained.detail).toContain("总控 → 主管 → 总控");
    expect(explained.requestId).toBe("req-cyc-1");
  });
});
