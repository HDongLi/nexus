import type {
  DispatchTopologyTaskInput,
  FunctionalRole,
  TopologyDispatchDirection,
  TopologyEdge,
  TopologyEdgeKind,
  TopologyNode,
} from "./agent-topology-types.ts";
import { formatOntologyDurationSeconds } from "./ontology.ts";
import { STALKER_STATE_LABELS, type StalkerMatrixState } from "./stalker.ts";

/**
 * 全系统职能 Agent 组织拓扑纯领域出口、中文规范术语与言行方向推导（2026-12-11 T-0130，设计 §2.1、§3.2、§5.2–§5.3）。
 */

export type {
  CreateTopologyEdgeInput,
  CreateTopologyNodeInput,
  DispatchTopologyTaskInput,
  FunctionalRole,
  FunctionalTopologyNode,
  ProjectTopologyNode,
  TopologyDispatchDirection,
  TopologyDispatchResult,
  TopologyDrawerTab,
  TopologyEdge,
  TopologyEdgeKind,
  TopologyLineage,
  TopologyLineageAncestor,
  TopologyNode,
  TopologyPeerCollaborator,
  TopologySnapshot,
  TopologySummary,
  UpdateTopologyNodeInput,
} from "./agent-topology-types.ts";

export {
  TOPOLOGY_MAX_EDGE_HOPS,
  TOPOLOGY_MAX_NODE_DEPTH,
  computeTopologyLevels,
  findDirectedSupervisesPath,
  previewEdgeGuard,
  type CandidateEdgeInput,
  type EdgeGuardPreview,
  type EdgePreviewErrorCode,
} from "./agent-topology-guard.ts";

export {
  buildCompactTopologyTree,
  collectHighlightedEdgeIds,
  compareFunctionalNodes,
  computeNodeRelationCounts,
  formatNodeRelationSummary,
  groupNodesBySwimlane,
  type CompactTreeEntry,
  type NodeRelationCounts,
  type ProjectDomainGroup,
  type TopologySwimlaneGroups,
} from "./agent-topology-tree.ts";

export interface AgentTopologySearch {
  project?: string;
}

export function parseAgentTopologySearch(raw: Record<string, unknown>): AgentTopologySearch {
  if (typeof raw.project === "string" && raw.project.trim() !== "") {
    return { project: raw.project.trim() };
  }
  return {};
}

export const FUNCTIONAL_ROLE_LABELS: Readonly<Record<FunctionalRole, string>> = {
  executive: "全局总控节点",
  domain_lead: "业务域主管节点",
  triage: "跨工程分诊节点",
  security_reviewer: "安全合规审查节点",
  ops_inspector: "跨机可用性巡检节点",
};

export const FUNCTIONAL_ROLE_OPTIONS: ReadonlyArray<{
  value: FunctionalRole;
  label: string;
  swimlaneHint: string;
}> = [
  { value: "executive", label: "全局总控节点", swimlaneHint: "顶层 · 全局宪章与公共规约总则" },
  { value: "domain_lead", label: "业务域主管节点", swimlaneHint: "中层 · 业务域专属规约承上启下" },
  { value: "triage", label: "跨工程分诊节点", swimlaneHint: "顶层 · 跨工程意见与信号归口分诊" },
  {
    value: "security_reviewer",
    label: "安全合规审查节点",
    swimlaneHint: "顶层 · 安全与凭据合规核查",
  },
  {
    value: "ops_inspector",
    label: "跨机可用性巡检节点",
    swimlaneHint: "顶层 · 健康可用性与发布核查",
  },
];

export const EDGE_KIND_LABELS: Readonly<Record<TopologyEdgeKind, string>> = {
  supervises: "管辖继承边",
  collaborates: "横向协同边",
};

export const DISPATCH_PRIORITY_OPTIONS: ReadonlyArray<{
  value: NonNullable<DispatchTopologyTaskInput["priority"]>;
  label: string;
}> = [
  { value: "normal", label: "常规" },
  { value: "high", label: "高优" },
  { value: "low", label: "低优" },
];

export interface ResolvedDispatchLink {
  readonly edge: TopologyEdge;
  readonly direction: TopologyDispatchDirection;
  readonly allowedSpeechActs: readonly StalkerMatrixState[];
}

const ALLOWED_DISPATCH_ACTS: Readonly<
  Record<TopologyDispatchDirection, readonly StalkerMatrixState[]>
> = {
  down: ["directive", "query", "opinion"],
  peer: ["query", "opinion", "pledge", "report"],
  up: ["request", "report", "query", "opinion", "pledge"],
};

/** 根据起点与终点之间的直接拓扑边推导 `@nexus/stalker` 言行方向切片与合法派单言行步集合（设计 §3.2 真值表）。 */
export function resolveDispatchLink(
  edges: readonly TopologyEdge[],
  fromNodeId: string,
  toNodeId: string,
): ResolvedDispatchLink | null {
  if (fromNodeId === "" || toNodeId === "" || fromNodeId === toNodeId) return null;
  for (const edge of edges) {
    if (
      edge.edgeKind === "supervises" &&
      edge.fromNodeId === fromNodeId &&
      edge.toNodeId === toNodeId
    ) {
      return { edge, direction: "down", allowedSpeechActs: ALLOWED_DISPATCH_ACTS.down };
    }
    if (
      edge.edgeKind === "supervises" &&
      edge.fromNodeId === toNodeId &&
      edge.toNodeId === fromNodeId
    ) {
      return { edge, direction: "up", allowedSpeechActs: ALLOWED_DISPATCH_ACTS.up };
    }
    if (
      edge.edgeKind === "collaborates" &&
      ((edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId) ||
        (edge.fromNodeId === toNodeId && edge.toNodeId === fromNodeId))
    ) {
      return { edge, direction: "peer", allowedSpeechActs: ALLOWED_DISPATCH_ACTS.peer };
    }
  }
  return null;
}

export function formatAllowedSpeechActs(acts: readonly StalkerMatrixState[]): string {
  return acts.map((act) => `${STALKER_STATE_LABELS[act]} (${act})`).join("、");
}

export function formatResponseSlaSeconds(seconds: number): string {
  return formatOntologyDurationSeconds(seconds);
}

export interface InheritedDispatchSla {
  readonly seconds: number;
  readonly sourceName: string;
  readonly inheritedFromSupervisor: boolean;
}

/** 推导未填显式死线时派单自动继承的目标岗位（或直属启用态督导上级最严）客观接球 SLA（设计 §5.2 & §6.2）。 */
export function resolveInheritedDispatchSla(
  nodes: readonly TopologyNode[],
  edges: readonly TopologyEdge[],
  toNodeId: string,
): InheritedDispatchSla | null {
  if (toNodeId === "") return null;
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const target = byId.get(toNodeId);
  if (target === undefined) return null;
  if (target.kind === "functional" && target.responseSlaSeconds !== null) {
    return {
      seconds: target.responseSlaSeconds,
      sourceName: target.name,
      inheritedFromSupervisor: false,
    };
  }
  let best: InheritedDispatchSla | null = null;
  for (const edge of edges) {
    if (edge.edgeKind !== "supervises" || edge.toNodeId !== toNodeId) continue;
    const sup = byId.get(edge.fromNodeId);
    if (
      sup === undefined ||
      sup.kind !== "functional" ||
      !sup.enabled ||
      sup.responseSlaSeconds === null
    ) {
      continue;
    }
    if (best === null || sup.responseSlaSeconds < best.seconds) {
      best = {
        seconds: sup.responseSlaSeconds,
        sourceName: sup.name,
        inheritedFromSupervisor: true,
      };
    }
  }
  return best;
}
