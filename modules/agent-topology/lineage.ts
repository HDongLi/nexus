import {
  FUNCTIONAL_ROLE_LABELS,
  FUNCTIONAL_ROLE_PRIORITY,
  type FunctionalTopologyNodeView,
  type TopologyEdgeView,
  type TopologyLineageAncestor,
  type TopologyLineageView,
  type TopologyNodeView,
  type TopologyPeerCollaborator,
} from "./schemas.ts";

/**
 * 自顶向下确定性能力与规约继承推导纯函数（2026-12-11 T-0129，设计 §3.1）。
 * 零数据库与系统 I/O：仅穿透 enabled === true 的上级 supervises 职能节点，
 * 按 (level, ROLE_PRIORITY, sortOrder, name zh-CN, nodeId) 四重稳定键合并 effectiveSkills 与 compiledCharter。
 */

export interface LiveTopologyGraph {
  readonly nodes: readonly TopologyNodeView[];
  readonly nodesById: ReadonlyMap<string, TopologyNodeView>;
  readonly edges: readonly TopologyEdgeView[];
}

export function compareFunctionalNodesForLineage(
  a: Pick<FunctionalTopologyNodeView, "level" | "functionalRole" | "sortOrder" | "name" | "nodeId">,
  b: Pick<FunctionalTopologyNodeView, "level" | "functionalRole" | "sortOrder" | "name" | "nodeId">,
): number {
  if (a.level !== b.level) return a.level - b.level;
  const prioDiff =
    FUNCTIONAL_ROLE_PRIORITY[a.functionalRole] - FUNCTIONAL_ROLE_PRIORITY[b.functionalRole];
  if (prioDiff !== 0) return prioDiff;
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const nameDiff = a.name.localeCompare(b.name, "zh-CN");
  if (nameDiff !== 0) return nameDiff;
  return a.nodeId.localeCompare(b.nodeId);
}

export function formatCharterBlock(
  node: Pick<FunctionalTopologyNodeView, "level" | "functionalRole" | "name" | "charterPrompt">,
): string | null {
  const trimmed = node.charterPrompt.trim();
  if (trimmed.length === 0) return null;
  const roleLabel = FUNCTIONAL_ROLE_LABELS[node.functionalRole];
  return `[L${String(node.level)} ${roleLabel} · ${node.name}]\n${trimmed}`;
}

export function computeEffectiveLineage(
  graph: LiveTopologyGraph,
  targetNodeId: string,
): TopologyLineageView | undefined {
  const target = graph.nodesById.get(targetNodeId);
  if (target === undefined) return undefined;

  // 反向 supervises 邻接表：toNodeId -> [fromNodeId, ...]
  const reverseSup = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.edgeKind !== "supervises") continue;
    const list = reverseSup.get(edge.toNodeId);
    if (list === undefined) {
      reverseSup.set(edge.toNodeId, [edge.fromNodeId]);
    } else {
      list.push(edge.fromNodeId);
    }
  }

  // 1. 反向 BFS 提取启用态祖先诱导子图（停用节点自身及其上游均阻断向下传导）
  const distanceByAncestorId = new Map<string, number>();
  const ancestorNodes: FunctionalTopologyNodeView[] = [];
  const queue: Array<{ nodeId: string; distance: number }> = [
    { nodeId: targetNodeId, distance: 0 },
  ];

  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (current === undefined) continue;
    const parents = reverseSup.get(current.nodeId);
    if (parents === undefined) continue;
    for (const parentId of parents) {
      if (distanceByAncestorId.has(parentId)) continue;
      const parentNode = graph.nodesById.get(parentId);
      if (parentNode === undefined || parentNode.kind !== "functional" || !parentNode.enabled) {
        continue;
      }
      const nextDistance = current.distance + 1;
      distanceByAncestorId.set(parentId, nextDistance);
      ancestorNodes.push(parentNode);
      queue.push({ nodeId: parentId, distance: nextDistance });
    }
  }

  // 2. 四重稳定拓扑序排列祖先节点（上级 level 严格小于下级 level）
  ancestorNodes.sort(compareFunctionalNodesForLineage);

  const ancestors: TopologyLineageAncestor[] = ancestorNodes.map((node) => ({
    nodeId: node.nodeId,
    name: node.name,
    functionalRole: node.functionalRole,
    domainCategory: node.domainCategory,
    level: node.level,
    distance: distanceByAncestorId.get(node.nodeId) ?? 1,
    charterPrompt: node.charterPrompt,
    inheritedSkills: [...node.inheritedSkills],
  }));

  // 3. 提取直接相连且启用态的横向平级协同节点（collaborates 对称）
  const peerCollaborators: TopologyPeerCollaborator[] = [];
  for (const edge of graph.edges) {
    if (edge.edgeKind !== "collaborates") continue;
    const peerId =
      edge.fromNodeId === targetNodeId
        ? edge.toNodeId
        : edge.toNodeId === targetNodeId
          ? edge.fromNodeId
          : undefined;
    if (peerId === undefined) continue;
    const peer = graph.nodesById.get(peerId);
    if (peer === undefined || !peer.enabled) continue;
    peerCollaborators.push({
      nodeId: peer.nodeId,
      kind: peer.kind,
      name: peer.name,
      functionalRole: peer.kind === "functional" ? peer.functionalRole : null,
      domainCategory: peer.domainCategory,
      edgeId: edge.id,
      label: edge.label,
    });
  }
  peerCollaborators.sort((a, b) => {
    const nameDiff = a.name.localeCompare(b.name, "zh-CN");
    return nameDiff !== 0 ? nameDiff : a.nodeId.localeCompare(b.nodeId);
  });

  // 4. 自顶向下保序去重合并 effectiveSkills 与 compiledCharter
  const seenSkills = new Set<string>();
  const effectiveSkills: string[] = [];
  const pushSkills = (skills: readonly string[]): void => {
    for (const raw of skills) {
      const trimmed = raw.trim();
      if (trimmed.length === 0 || seenSkills.has(trimmed)) continue;
      seenSkills.add(trimmed);
      effectiveSkills.push(trimmed);
    }
  };

  const charterBlocks: string[] = [];
  for (const ancestor of ancestorNodes) {
    pushSkills(ancestor.inheritedSkills);
    const block = formatCharterBlock(ancestor);
    if (block !== null) charterBlocks.push(block);
  }
  if (target.kind === "functional" && target.enabled) {
    pushSkills(target.inheritedSkills);
    const selfBlock = formatCharterBlock(target);
    if (selfBlock !== null) charterBlocks.push(selfBlock);
  }

  return {
    nodeId: target.nodeId,
    kind: target.kind,
    name: target.name,
    functionalRole: target.kind === "functional" ? target.functionalRole : null,
    domainCategory: target.domainCategory,
    level: target.level,
    enabled: target.enabled,
    ancestors,
    peerCollaborators,
    effectiveSkills,
    compiledCharter: charterBlocks.join("\n\n"),
  };
}

export interface ResolvedDispatchDeadline {
  readonly responseSlaSeconds: number | null;
  readonly deadlineMinutes: number;
  readonly deadlineAt: string;
}

const DEFAULT_DISPATCH_DEADLINE_MINUTES = 30;

/**
 * 推导派单初始死线（2026-12-12 T-0137，设计 §5.2）：
 * 显式 deadlineMinutes 优先；否则取目标职能节点的 responseSlaSeconds，
 * 或目标节点直属启用态督导上级中最严 SLA；均未配置回退 30 分钟。
 */
export function resolveTopologyDispatchDeadline(
  graph: LiveTopologyGraph,
  toNode: TopologyNodeView,
  now: Date,
  explicitDeadlineMinutes?: number | undefined,
): ResolvedDispatchDeadline {
  if (explicitDeadlineMinutes !== undefined) {
    return {
      responseSlaSeconds: null,
      deadlineMinutes: explicitDeadlineMinutes,
      deadlineAt: new Date(now.getTime() + explicitDeadlineMinutes * 60_000).toISOString(),
    };
  }
  let matchedSla: number | null =
    toNode.kind === "functional" && toNode.responseSlaSeconds !== null
      ? toNode.responseSlaSeconds
      : null;
  if (matchedSla === null) {
    for (const edge of graph.edges) {
      if (edge.edgeKind !== "supervises" || edge.toNodeId !== toNode.nodeId) continue;
      const supervisor = graph.nodesById.get(edge.fromNodeId);
      if (
        supervisor === undefined ||
        supervisor.kind !== "functional" ||
        !supervisor.enabled ||
        supervisor.responseSlaSeconds === null
      ) {
        continue;
      }
      matchedSla =
        matchedSla === null
          ? supervisor.responseSlaSeconds
          : Math.min(matchedSla, supervisor.responseSlaSeconds);
    }
  }
  if (matchedSla !== null) {
    return {
      responseSlaSeconds: matchedSla,
      deadlineMinutes: Math.max(1, Math.ceil(matchedSla / 60)),
      deadlineAt: new Date(now.getTime() + matchedSla * 1_000).toISOString(),
    };
  }
  return {
    responseSlaSeconds: null,
    deadlineMinutes: DEFAULT_DISPATCH_DEADLINE_MINUTES,
    deadlineAt: new Date(now.getTime() + DEFAULT_DISPATCH_DEADLINE_MINUTES * 60_000).toISOString(),
  };
}
