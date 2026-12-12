import {
  STALKER_MATRIX_STATES,
  type StalkerActorDirection,
  type StalkerMatrixState,
} from "@nexus/stalker";
import { describe, expect, it } from "vitest";
import {
  agentTopologyErrorCodes,
  aggregateStalkerCountsByProject,
  compileTopologyDispatchText,
  computeEffectiveLineage,
  resolveTopologyDispatchEdge,
  validateTopologyEdgeAddition,
  validateTopologySpeechAct,
  type DagEdgeLike,
  type DagNodeLike,
  type FunctionalTopologyNodeView,
  type LiveTopologyGraph,
  type ProjectTopologyNodeView,
  type TopologyEdgeView,
  type TopologyNodeView,
} from "./index.ts";

const ISO = "2026-12-11T10:00:00.000Z";
const DEADLINE_ISO = "2026-12-11T10:30:00.000Z";

function makeFuncNode(
  overrides: Partial<FunctionalTopologyNodeView> & { nodeId: string; name: string },
): FunctionalTopologyNodeView {
  const role = overrides.functionalRole ?? "domain_lead";
  return {
    kind: "functional",
    functionalRole: role,
    swimlane: role === "domain_lead" ? "mid_domain" : "top_global",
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
    ...overrides,
  };
}

const makeProjNode = (projectId: string, name: string, level = 1): ProjectTopologyNodeView => ({
  nodeId: `project:${projectId}`,
  kind: "project",
  projectId,
  slug: name,
  name,
  avatar: "P",
  swimlane: "bottom_project",
  domainCategory: "产品与研发",
  enabled: true,
  level,
  openQueueCount: 0,
  activeStalkerCount: 0,
  pendingBallCount: 0,
  overdueCount: 0,
  createdAt: ISO,
  updatedAt: ISO,
});

const makeEdge = (
  id: string,
  fromNodeId: string,
  toNodeId: string,
  edgeKind: "supervises" | "collaborates",
  label = "",
): TopologyEdgeView => ({
  id,
  fromNodeId,
  toNodeId,
  edgeKind,
  label,
  createdById: null,
  createdAt: ISO,
});

describe("DAG 防环、四层深度上限与边端点正交守卫（design.md §2.3）", () => {
  const nodes: DagNodeLike[] = [
    { nodeId: "func:l1", kind: "functional" },
    { nodeId: "func:l2", kind: "functional" },
    { nodeId: "func:l3", kind: "functional" },
    { nodeId: "func:l4", kind: "functional" },
    { nodeId: "project:p1", kind: "project" },
    { nodeId: "project:p2", kind: "project" },
  ];

  it("拦截自环、缺失端点、工程叶子作管辖源及双工程直接私连协同", () => {
    const check = (fromNodeId: string, toNodeId: string, edgeKind: "supervises" | "collaborates") =>
      validateTopologyEdgeAddition(nodes, [], { fromNodeId, toNodeId, edgeKind });

    expect(check("func:l1", "func:l1", "supervises")).toMatchObject({
      ok: false,
      status: 400,
      code: agentTopologyErrorCodes.selfLoopForbidden,
    });
    expect(check("func:l1", "func:missing", "supervises")).toMatchObject({
      ok: false,
      status: 404,
      code: agentTopologyErrorCodes.notFound,
    });
    expect(check("project:p1", "func:l2", "supervises")).toMatchObject({
      ok: false,
      status: 400,
      code: agentTopologyErrorCodes.projectCannotSupervise,
    });
    expect(check("project:p1", "project:p2", "collaborates")).toMatchObject({
      ok: false,
      status: 400,
      code: agentTopologyErrorCodes.invalidCollaborationEndpoints,
    });
  });

  it("拦截重边、纵横关系正交冲突及 2 节点 / 3 节点有向环路并返回精确 cyclePath", () => {
    const baseEdges: DagEdgeLike[] = [
      { fromNodeId: "func:l1", toNodeId: "func:l2", edgeKind: "supervises" },
      { fromNodeId: "func:l2", toNodeId: "func:l3", edgeKind: "supervises" },
      { fromNodeId: "func:l3", toNodeId: "project:p2", edgeKind: "collaborates" },
    ];
    const check = (fromNodeId: string, toNodeId: string, edgeKind: "supervises" | "collaborates") =>
      validateTopologyEdgeAddition(nodes, baseEdges, { fromNodeId, toNodeId, edgeKind });

    expect(check("func:l1", "func:l2", "supervises")).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.edgeDuplicate,
    });
    expect(check("project:p2", "func:l3", "collaborates")).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.edgeDuplicate,
    });
    expect(check("func:l1", "func:l3", "collaborates")).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.relationConflict,
    });
    expect(check("func:l3", "project:p2", "supervises")).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.relationConflict,
    });
    expect(check("func:l2", "func:l1", "supervises")).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.cycleDetected,
      details: { cyclePath: ["func:l2", "func:l1", "func:l2"] },
    });
    expect(check("func:l3", "func:l1", "supervises")).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.cycleDetected,
      details: { cyclePath: ["func:l3", "func:l1", "func:l2", "func:l3"] },
    });
  });

  it("放行 4 层节点（3 跳纵向管辖边）并精确拦截第 5 层超深连线", () => {
    const chain3: DagEdgeLike[] = [
      { fromNodeId: "func:l1", toNodeId: "func:l2", edgeKind: "supervises" },
      { fromNodeId: "func:l2", toNodeId: "func:l3", edgeKind: "supervises" },
    ];
    expect(
      validateTopologyEdgeAddition(nodes, chain3, {
        fromNodeId: "func:l3",
        toNodeId: "func:l4",
        edgeKind: "supervises",
      }),
    ).toMatchObject({ ok: true, maxNodeDepth: 4 });

    const chain4: DagEdgeLike[] = [
      ...chain3,
      { fromNodeId: "func:l3", toNodeId: "func:l4", edgeKind: "supervises" },
    ];
    expect(
      validateTopologyEdgeAddition(nodes, chain4, {
        fromNodeId: "func:l4",
        toNodeId: "project:p1",
        edgeKind: "supervises",
      }),
    ).toMatchObject({
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.maxDepthExceeded,
      details: { maxNodeDepth: 4, maxEdgeHops: 3, attemptedNodeDepth: 5 },
    });
  });
});

describe("自顶向下有效血缘规约合并、热停用阻断与 Stalker 三项计数谓词（design.md §2.1 & §3.1）", () => {
  it("多父菱形 DAG 按四重稳定序合并去重 skills 与 charter，停用中间节点即刻阻断上游分支传导", () => {
    const pId = "11111111-1111-4111-8111-111111111111";
    const exec = makeFuncNode({
      nodeId: "func:exec",
      name: "全局总控",
      functionalRole: "executive",
      level: 1,
      charterPrompt: "全局总则：每次变更必须通过契约闸。",
      inheritedSkills: ["contract-first", "zero-secret"],
    });
    const lead = makeFuncNode({
      nodeId: "func:lead",
      name: "研发域主管",
      functionalRole: "domain_lead",
      domainCategory: "产品与研发",
      level: 2,
      charterPrompt: "研发域规范：严格单文件 400 行。",
      inheritedSkills: ["zero-secret", "deep-module"],
    });
    const secDisabled = makeFuncNode({
      nodeId: "func:sec-off",
      name: "暂停审查节点",
      functionalRole: "security_reviewer",
      level: 2,
      enabled: false,
      charterPrompt: "已停用规约不应下传",
      inheritedSkills: ["disabled-skill"],
    });
    const upstreamOfDisabled = makeFuncNode({
      nodeId: "func:up-off",
      name: "仅挂在停用节点上的上级",
      functionalRole: "executive",
      level: 1,
      charterPrompt: "经停用中间节点的上游亦不应下传",
      inheritedSkills: ["upstream-blocked-skill"],
    });
    const triagePeer = makeFuncNode({
      nodeId: "func:triage",
      name: "跨工程分诊台",
      functionalRole: "triage",
      level: 1,
    });
    const proj = makeProjNode(pId, "cert-app", 3);

    const nodes: TopologyNodeView[] = [
      exec,
      upstreamOfDisabled,
      lead,
      secDisabled,
      triagePeer,
      proj,
    ];
    const edges: TopologyEdgeView[] = [
      makeEdge("00000000-0000-4000-8000-000000000001", "func:exec", "func:lead", "supervises"),
      makeEdge("00000000-0000-4000-8000-000000000002", "func:lead", proj.nodeId, "supervises"),
      makeEdge("00000000-0000-4000-8000-000000000003", "func:up-off", "func:sec-off", "supervises"),
      makeEdge("00000000-0000-4000-8000-000000000004", "func:sec-off", proj.nodeId, "supervises"),
      makeEdge(
        "00000000-0000-4000-8000-000000000005",
        "func:triage",
        proj.nodeId,
        "collaborates",
        "异常分诊协同",
      ),
    ];
    const graph: LiveTopologyGraph = {
      nodes,
      nodesById: new Map(nodes.map((n) => [n.nodeId, n])),
      edges,
    };

    const lineage = computeEffectiveLineage(graph, proj.nodeId)!;
    expect(lineage.ancestors.map((a) => a.nodeId)).toEqual(["func:exec", "func:lead"]);
    expect(lineage.effectiveSkills).toEqual(["contract-first", "zero-secret", "deep-module"]);
    expect(lineage.compiledCharter).toBe(
      "[L1 全局总控节点 · 全局总控]\n全局总则：每次变更必须通过契约闸。\n\n[L2 业务域主管节点 · 研发域主管]\n研发域规范：严格单文件 400 行。",
    );
    expect(lineage.peerCollaborators).toEqual([
      {
        nodeId: "func:triage",
        kind: "functional",
        name: "跨工程分诊台",
        functionalRole: "triage",
        domainCategory: "",
        edgeId: "00000000-0000-4000-8000-000000000005",
        label: "异常分诊协同",
      },
    ]);
  });

  it("Stalker 三项聚合谓词严格区分在途队列球、人工待接球、超期违约与已封存终态", () => {
    const p1 = "22222222-2222-4222-8222-222222222222";
    const map = aggregateStalkerCountsByProject([
      { projectId: p1, status: "open", ballKind: "agent_role", isTerminal: false },
      { projectId: p1, status: "working", ballKind: "agent_role", isTerminal: false },
      { projectId: p1, status: "blocked", ballKind: "project_admin", isTerminal: false },
      { projectId: p1, status: "open", ballKind: "system_admin", isTerminal: false },
      { projectId: p1, status: "blocked", ballKind: "submitter", isTerminal: false },
      { projectId: p1, status: "expired", ballKind: "project_admin", isTerminal: false },
      { projectId: p1, status: "completed", ballKind: "none", isTerminal: true },
    ]);
    expect(map.get(p1)).toEqual({ activeStalkerCount: 6, pendingBallCount: 3, overdueCount: 1 });
  });
});

describe("@nexus/stalker 8×8 三方向言行真值表（24 格全覆盖）与任务单编译（design.md §3.2）", () => {
  const ALLOWED_BY_DIRECTION: Record<StalkerActorDirection, readonly StalkerMatrixState[]> = {
    down: ["directive", "query", "opinion"],
    peer: ["query", "opinion", "pledge", "report"],
    up: ["request", "report", "query", "opinion", "pledge"],
  };

  it("down / peer / up × 8 态共 24 种组合与 design.md §3.2 真值表 100% 一致", () => {
    for (const direction of ["down", "peer", "up"] as const) {
      const allowedSet = new Set(ALLOWED_BY_DIRECTION[direction]);
      for (const speechAct of STALKER_MATRIX_STATES) {
        const res = validateTopologySpeechAct({
          direction,
          speechAct,
          occurredAt: ISO,
          deadlineAt: DEADLINE_ISO,
        });
        expect(res.ok, `${direction} -> ${speechAct}`).toBe(allowedSet.has(speechAct));
      }
    }
  });

  it("准确推导 down/up/peer 方向并将编译任务文本安全钳制在 18000 码点以内", () => {
    const pId = "33333333-3333-4333-8333-333333333333";
    const exec = makeFuncNode({
      nodeId: "func:exec",
      name: "全局总控",
      functionalRole: "executive",
      charterPrompt: "规".repeat(15_000),
      inheritedSkills: ["audit-trail"],
    });
    const proj = makeProjNode(pId, "billing-core", 2);
    const supEdge = makeEdge(
      "00000000-0000-4000-8000-000000000009",
      exec.nodeId,
      proj.nodeId,
      "supervises",
    );
    expect(resolveTopologyDispatchEdge([supEdge], exec.nodeId, proj.nodeId)?.direction).toBe(
      "down",
    );
    expect(resolveTopologyDispatchEdge([supEdge], proj.nodeId, exec.nodeId)?.direction).toBe("up");

    const graph: LiveTopologyGraph = {
      nodes: [exec, proj],
      nodesById: new Map<string, TopologyNodeView>([
        [exec.nodeId, exec],
        [proj.nodeId, proj],
      ]),
      edges: [supEdge],
    };
    const text = compileTopologyDispatchText({
      fromNode: exec,
      toNode: proj,
      edge: supEdge,
      direction: "down",
      speechAct: "directive",
      hop: 1,
      deadlineMinutes: 30,
      deadlineAt: DEADLINE_ISO,
      lineage: computeEffectiveLineage(graph, proj.nodeId)!,
      goalSummary: "核查导出接口错误码一致性并补齐回归测试",
    });
    expect(text).toContain("[组织拓扑受控派单 · 指令 (directive) · 方向 down · 跳数 hop=1/3]");
    expect(text).toContain("audit-trail");
    expect([...text].length).toBeLessThanOrEqual(18_000);
  });
});
