import { PORTAL_CATEGORY_PRESETS } from "./portal.ts";
import type {
  FunctionalRole,
  FunctionalTopologyNode,
  ProjectTopologyNode,
  TopologyEdge,
  TopologyNode,
} from "./agent-topology-types.ts";

/**
 * 组织拓扑三层泳道分组、无障碍关系计数、关联边高亮与窄于 768 像素紧凑层级树纯函数
 * （2026-12-11 T-0130，设计 §5.2）。
 */

const ROLE_ORDER: Readonly<Record<FunctionalRole, number>> = {
  executive: 0,
  domain_lead: 1,
  security_reviewer: 2,
  ops_inspector: 3,
  triage: 4,
};

export interface ProjectDomainGroup {
  readonly key: string;
  readonly label: string;
  readonly nodes: readonly ProjectTopologyNode[];
}

export interface TopologySwimlaneGroups {
  readonly topGlobal: readonly FunctionalTopologyNode[];
  readonly midDomain: readonly FunctionalTopologyNode[];
  readonly bottomProjectGroups: readonly ProjectDomainGroup[];
}

export function compareFunctionalNodes(
  a: FunctionalTopologyNode,
  b: FunctionalTopologyNode,
): number {
  const roleDiff = ROLE_ORDER[a.functionalRole] - ROLE_ORDER[b.functionalRole];
  if (roleDiff !== 0) return roleDiff;
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const nameDiff = a.name.localeCompare(b.name, "zh-CN");
  return nameDiff !== 0 ? nameDiff : a.nodeId.localeCompare(b.nodeId);
}

/** 将拓扑全图节点划分为三层泳道，底层在册工程按五大价值链预设优先 + 自定义字典序 + 未分组归栏。 */
export function groupNodesBySwimlane(nodes: readonly TopologyNode[]): TopologySwimlaneGroups {
  const topGlobal: FunctionalTopologyNode[] = [];
  const midDomain: FunctionalTopologyNode[] = [];
  const byCat = new Map<string, ProjectTopologyNode[]>();
  const uncategorized: ProjectTopologyNode[] = [];

  for (const node of nodes) {
    if (node.kind === "functional") {
      if (node.swimlane === "mid_domain") midDomain.push(node);
      else topGlobal.push(node);
    } else if (node.domainCategory.trim() === "") {
      uncategorized.push(node);
    } else {
      const cat = node.domainCategory.trim();
      const list = byCat.get(cat);
      if (list === undefined) byCat.set(cat, [node]);
      else list.push(node);
    }
  }

  topGlobal.sort(compareFunctionalNodes);
  midDomain.sort(compareFunctionalNodes);
  const sortProjects = (list: ProjectTopologyNode[]) =>
    list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.slug.localeCompare(b.slug));

  const presetSet = new Set<string>(PORTAL_CATEGORY_PRESETS);
  const orderedCats = [
    ...PORTAL_CATEGORY_PRESETS.filter((p) => byCat.has(p)),
    ...[...byCat.keys()]
      .filter((c) => !presetSet.has(c))
      .sort((a, b) => a.localeCompare(b, "zh-CN")),
  ];

  const bottomProjectGroups: ProjectDomainGroup[] = orderedCats.map((cat) => {
    const items = byCat.get(cat) ?? [];
    sortProjects(items);
    return { key: `cat:${cat}`, label: cat, nodes: items };
  });
  if (uncategorized.length > 0) {
    sortProjects(uncategorized);
    bottomProjectGroups.push({ key: "uncategorized", label: "未分组工程", nodes: uncategorized });
  }

  return { topGlobal, midDomain, bottomProjectGroups };
}

export interface NodeRelationCounts {
  readonly supervisorCount: number;
  readonly subordinateCount: number;
  readonly collaboratorCount: number;
}

export function computeNodeRelationCounts(
  nodes: readonly TopologyNode[],
  edges: readonly TopologyEdge[],
): Map<string, NodeRelationCounts> {
  const valid = new Set(nodes.map((n) => n.nodeId));
  const supIn = new Map<string, number>();
  const supOut = new Map<string, number>();
  const col = new Map<string, number>();
  for (const edge of edges) {
    if (!valid.has(edge.fromNodeId) || !valid.has(edge.toNodeId)) continue;
    if (edge.edgeKind === "supervises") {
      supOut.set(edge.fromNodeId, (supOut.get(edge.fromNodeId) ?? 0) + 1);
      supIn.set(edge.toNodeId, (supIn.get(edge.toNodeId) ?? 0) + 1);
    } else {
      col.set(edge.fromNodeId, (col.get(edge.fromNodeId) ?? 0) + 1);
      col.set(edge.toNodeId, (col.get(edge.toNodeId) ?? 0) + 1);
    }
  }
  const out = new Map<string, NodeRelationCounts>();
  for (const id of valid) {
    out.set(id, {
      supervisorCount: supIn.get(id) ?? 0,
      subordinateCount: supOut.get(id) ?? 0,
      collaboratorCount: col.get(id) ?? 0,
    });
  }
  return out;
}

export function formatNodeRelationSummary(counts: NodeRelationCounts | undefined): string {
  const c = counts ?? { supervisorCount: 0, subordinateCount: 0, collaboratorCount: 0 };
  return `上级 ${String(c.supervisorCount)} · 下辖 ${String(c.subordinateCount)} · 协同 ${String(c.collaboratorCount)}`;
}

/** 计算与当前选中节点关联的高亮连线 ID 集合（含其上游祖先链、直接下辖边与直接协同边）。 */
export function collectHighlightedEdgeIds(
  selectedNodeId: string | null,
  edges: readonly TopologyEdge[],
): ReadonlySet<string> {
  if (selectedNodeId === null) return new Set<string>();
  const highlighted = new Set<string>();
  const queue: string[] = [selectedNodeId];
  const seenAncestors = new Set<string>([selectedNodeId]);
  while (queue.length > 0) {
    const target = queue.shift()!;
    for (const edge of edges) {
      if (edge.edgeKind === "supervises" && edge.toNodeId === target) {
        highlighted.add(edge.id);
        if (!seenAncestors.has(edge.fromNodeId)) {
          seenAncestors.add(edge.fromNodeId);
          queue.push(edge.fromNodeId);
        }
      }
    }
  }
  for (const edge of edges) {
    if (edge.fromNodeId === selectedNodeId || edge.toNodeId === selectedNodeId) {
      highlighted.add(edge.id);
    }
  }
  return highlighted;
}

export interface CompactTreeEntry {
  readonly key: string;
  readonly node: TopologyNode;
  readonly collaborators: readonly string[];
  readonly children: readonly CompactTreeEntry[];
}

/** 构造窄于 768 像素（`430×932`）紧凑层级树：从 L1 根职能节点递归展开管辖子树，底部归组未挂载独立工程叶子。 */
export function buildCompactTopologyTree(
  nodes: readonly TopologyNode[],
  edges: readonly TopologyEdge[],
): {
  readonly roots: readonly CompactTreeEntry[];
  readonly standaloneProjects: readonly ProjectTopologyNode[];
} {
  const byId = new Map<string, TopologyNode>(nodes.map((n) => [n.nodeId, n]));
  const childrenMap = new Map<string, string[]>();
  const inDegSup = new Map<string, number>();
  const collabNames = new Map<string, string[]>();

  for (const n of nodes) inDegSup.set(n.nodeId, 0);
  for (const e of edges) {
    const from = byId.get(e.fromNodeId);
    const to = byId.get(e.toNodeId);
    if (from === undefined || to === undefined) continue;
    if (e.edgeKind === "supervises") {
      childrenMap.set(from.nodeId, [...(childrenMap.get(from.nodeId) ?? []), to.nodeId]);
      inDegSup.set(to.nodeId, (inDegSup.get(to.nodeId) ?? 0) + 1);
    } else {
      collabNames.set(from.nodeId, [...(collabNames.get(from.nodeId) ?? []), to.name]);
      collabNames.set(to.nodeId, [...(collabNames.get(to.nodeId) ?? []), from.name]);
    }
  }

  const buildBranch = (
    nodeId: string,
    trail: ReadonlySet<string>,
    prefix: string,
  ): CompactTreeEntry | null => {
    const node = byId.get(nodeId);
    if (node === undefined || trail.has(nodeId)) return null;
    const nextTrail = new Set(trail);
    nextTrail.add(nodeId);
    const rawChildren = (childrenMap.get(nodeId) ?? [])
      .map((id) => byId.get(id))
      .filter((n): n is TopologyNode => n !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const children = rawChildren
      .map((child) => buildBranch(child.nodeId, nextTrail, `${prefix}/${child.nodeId}`))
      .filter((item): item is CompactTreeEntry => item !== null);
    return { key: prefix, node, collaborators: collabNames.get(nodeId) ?? [], children };
  };

  const roots = nodes
    .filter(
      (n): n is FunctionalTopologyNode =>
        n.kind === "functional" && (inDegSup.get(n.nodeId) ?? 0) === 0,
    )
    .sort(compareFunctionalNodes)
    .map((r) => buildBranch(r.nodeId, new Set(), r.nodeId))
    .filter((item): item is CompactTreeEntry => item !== null);
  const standaloneProjects = nodes
    .filter(
      (n): n is ProjectTopologyNode => n.kind === "project" && (inDegSup.get(n.nodeId) ?? 0) === 0,
    )
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

  return { roots, standaloneProjects };
}
