/**
 * 组织拓扑客户端即时有向无环图（DAG）防环与四层限深预检纯函数（2026-12-11 T-0130，设计 §2.3 & §5.3）。
 * 与后端 `validateTopologyEdgeAddition` 保持同一套六条数学不变量，供抽屉在选择候选连线端点时即时反馈。
 */

export type GuardNodeKind = "functional" | "project";
export type GuardEdgeKind = "supervises" | "collaborates";

export interface GuardNodeLike {
  readonly nodeId: string;
  readonly kind: GuardNodeKind;
  readonly name: string;
}

export interface GuardEdgeLike {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly edgeKind: GuardEdgeKind;
}

export interface CandidateEdgeInput {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly edgeKind: GuardEdgeKind;
}

export const TOPOLOGY_MAX_NODE_DEPTH = 4;
export const TOPOLOGY_MAX_EDGE_HOPS = 3;

export type EdgePreviewErrorCode =
  | "not_found"
  | "topology_self_loop_forbidden"
  | "topology_project_cannot_supervise"
  | "topology_invalid_collaboration_endpoints"
  | "topology_edge_duplicate"
  | "topology_relation_conflict"
  | "topology_cycle_detected"
  | "topology_max_depth_exceeded";

export type EdgeGuardPreview =
  | { readonly ok: true; readonly maxNodeDepth: number }
  | {
      readonly ok: false;
      readonly code: EdgePreviewErrorCode;
      readonly title: string;
      readonly detail: string;
      readonly cyclePath?: readonly string[];
      readonly cycleNames?: readonly string[];
      readonly attemptedNodeDepth?: number;
    };

function reject(
  code: EdgePreviewErrorCode,
  title: string,
  detail: string,
  extra?: {
    cyclePath?: readonly string[];
    cycleNames?: readonly string[];
    attemptedNodeDepth?: number;
  },
): EdgeGuardPreview {
  return { ok: false, code, title, detail, ...extra };
}

/** 在纵向管辖有向子图中以确定性 BFS 搜索 start -> target 的最短路径。 */
export function findDirectedSupervisesPath(
  edges: readonly GuardEdgeLike[],
  startNodeId: string,
  targetNodeId: string,
): string[] | null {
  if (startNodeId === targetNodeId) return [startNodeId];
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.edgeKind !== "supervises") continue;
    const list = adj.get(edge.fromNodeId);
    if (list === undefined) adj.set(edge.fromNodeId, [edge.toNodeId]);
    else if (!list.includes(edge.toNodeId)) list.push(edge.toNodeId);
  }
  for (const targets of adj.values()) targets.sort();

  const parent = new Map<string, string | null>([[startNodeId, null]]);
  const queue: string[] = [startNodeId];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (current === undefined) continue;
    for (const next of adj.get(current) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, current);
      if (next === targetNodeId) {
        const path: string[] = [];
        let cursor: string | null | undefined = targetNodeId;
        while (cursor !== null && cursor !== undefined) {
          path.push(cursor);
          cursor = parent.get(cursor);
        }
        return path.reverse();
      }
      queue.push(next);
    }
  }
  return null;
}

/** 按 Kahn 拓扑序计算无环管辖子图中各节点的 1-基层级深度 level(x) <= 4。 */
export function computeTopologyLevels(
  nodeIds: Iterable<string>,
  edges: readonly GuardEdgeLike[],
):
  | {
      readonly hasCycle: false;
      readonly levels: Map<string, number>;
      readonly maxNodeDepth: number;
    }
  | { readonly hasCycle: true } {
  const allIds = new Set<string>(nodeIds);
  const levels = new Map<string, number>();
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of allIds) {
    levels.set(id, 1);
    inDeg.set(id, 0);
    adj.set(id, []);
  }
  const seenPairs = new Set<string>();
  for (const edge of edges) {
    if (edge.edgeKind !== "supervises") continue;
    if (!allIds.has(edge.fromNodeId) || !allIds.has(edge.toNodeId)) continue;
    const key = `${edge.fromNodeId}\u0000${edge.toNodeId}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    adj.get(edge.fromNodeId)?.push(edge.toNodeId);
    inDeg.set(edge.toNodeId, (inDeg.get(edge.toNodeId) ?? 0) + 1);
  }

  const queue = [...inDeg.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([id]) => id)
    .sort();
  let visited = 0;
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    if (u === undefined) continue;
    visited += 1;
    const uLevel = levels.get(u) ?? 1;
    for (const v of adj.get(u) ?? []) {
      levels.set(v, Math.max(levels.get(v) ?? 1, uLevel + 1));
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }

  if (visited < allIds.size) return { hasCycle: true };
  let maxNodeDepth = 0;
  for (const lvl of levels.values()) if (lvl > maxNodeDepth) maxNodeDepth = lvl;
  return { hasCycle: false, levels, maxNodeDepth };
}

/** 客户端即时预检候选拓扑连线：检测自环、叶子管辖、双工程私连、重边、纵横冲突、有向环路及超 4 层深度。 */
export function previewEdgeGuard(
  nodes: readonly GuardNodeLike[],
  edges: readonly GuardEdgeLike[],
  candidate: CandidateEdgeInput,
): EdgeGuardPreview {
  const fromId = candidate.fromNodeId.trim();
  const toId = candidate.toNodeId.trim();
  if (fromId === toId) {
    return reject(
      "topology_self_loop_forbidden",
      "禁止节点自环连线",
      "起点与终点不能选择同一个拓扑节点，请选择不同的目标节点。",
    );
  }

  const nodeById = new Map<string, GuardNodeLike>(nodes.map((n) => [n.nodeId, n]));
  const fromNode = nodeById.get(fromId);
  const toNode = nodeById.get(toId);
  if (fromNode === undefined || toNode === undefined) {
    return reject(
      "not_found",
      "连线端点不存在",
      "所选起点或终点节点不在当前存活拓扑中，请刷新后重选。",
    );
  }
  if (candidate.edgeKind === "supervises" && fromNode.kind === "project") {
    return reject(
      "topology_project_cannot_supervise",
      "工程叶子不可作为管辖起点",
      "在册工程节点严格作为纵向管辖树叶子，不能向下管辖其他节点。",
    );
  }
  if (
    candidate.edgeKind === "collaborates" &&
    fromNode.kind === "project" &&
    toNode.kind === "project"
  ) {
    return reject(
      "topology_invalid_collaboration_endpoints",
      "禁止两个工程叶子直接私连",
      "横向协同边至少一端须为跨工程职能节点，请经由分诊或审查等职能节点编排协同。",
    );
  }

  const activeEdges = edges.filter((e) => nodeById.has(e.fromNodeId) && nodeById.has(e.toNodeId));
  const isDup = activeEdges.some(
    (e) =>
      e.edgeKind === candidate.edgeKind &&
      ((e.fromNodeId === fromId && e.toNodeId === toId) ||
        (candidate.edgeKind === "collaborates" && e.fromNodeId === toId && e.toNodeId === fromId)),
  );
  if (isDup) {
    return reject(
      "topology_edge_duplicate",
      "已存在相同类型的连线",
      `「${fromNode.name}」与「${toNode.name}」之间已建立该类拓扑连线，无需重复添加。`,
    );
  }

  if (candidate.edgeKind === "collaborates") {
    const supPath =
      findDirectedSupervisesPath(activeEdges, fromId, toId) ??
      findDirectedSupervisesPath(activeEdges, toId, fromId);
    if (supPath !== null) {
      return reject(
        "topology_relation_conflict",
        "纵横关系正交互斥",
        "两端节点在纵向管辖树中已存在上下级继承路径，不能再叠加平级横向协同边。",
      );
    }
    const levelOut = computeTopologyLevels(nodeById.keys(), activeEdges);
    return levelOut.hasCycle
      ? reject("topology_cycle_detected", "拓扑管辖图存在环路", "请先解除既有环路。")
      : { ok: true, maxNodeDepth: levelOut.maxNodeDepth };
  }

  const pathFromToBack = findDirectedSupervisesPath(activeEdges, toId, fromId);
  if (pathFromToBack !== null) {
    const cyclePath = [fromId, ...pathFromToBack];
    const cycleNames = cyclePath.map((id) => nodeById.get(id)?.name ?? id);
    return reject(
      "topology_cycle_detected",
      "检测到有向管辖环路",
      `将形成管辖环路：${cycleNames.join(" → ")}`,
      { cyclePath, cycleNames },
    );
  }

  const nextEdges: GuardEdgeLike[] = [
    ...activeEdges,
    { fromNodeId: fromId, toNodeId: toId, edgeKind: "supervises" },
  ];
  for (const collab of activeEdges) {
    if (collab.edgeKind !== "collaborates") continue;
    if (
      findDirectedSupervisesPath(nextEdges, collab.fromNodeId, collab.toNodeId) !== null ||
      findDirectedSupervisesPath(nextEdges, collab.toNodeId, collab.fromNodeId) !== null
    ) {
      return reject(
        "topology_relation_conflict",
        "与既有横向协同边产生上下级冲突",
        "建立该管辖边后将使已建立横向协同的节点对变成上下级关系，请先移除冲突的横向协同边。",
      );
    }
  }

  const levelOut = computeTopologyLevels(nodeById.keys(), nextEdges);
  if (levelOut.hasCycle) {
    return reject(
      "topology_cycle_detected",
      "检测到有向管辖环路",
      "新增该管辖连线将破坏有向无环图不变量。",
    );
  }
  if (levelOut.maxNodeDepth > TOPOLOGY_MAX_NODE_DEPTH) {
    return reject(
      "topology_max_depth_exceeded",
      "超出 4 层节点管辖深度上限",
      `新增连线后纵向层级将达到 L${String(levelOut.maxNodeDepth)}/${String(TOPOLOGY_MAX_NODE_DEPTH)}（最多允许 4 层节点 / 3 跳纵向管辖边）。`,
      { attemptedNodeDepth: levelOut.maxNodeDepth },
    );
  }
  return { ok: true, maxNodeDepth: levelOut.maxNodeDepth };
}
