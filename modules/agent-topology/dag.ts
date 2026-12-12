import {
  agentTopologyErrorCodes,
  type AgentTopologyErrorCode,
  type AgentTopologyHttpStatus,
} from "./codes.ts";
import {
  TOPOLOGY_MAX_EDGE_HOPS,
  TOPOLOGY_MAX_NODE_DEPTH,
  type TopologyEdgeKind,
  type TopologyNodeKind,
} from "./schemas.ts";

/**
 * 组织拓扑纯函数有向无环图（DAG）与四层深度守卫（2026-12-11 T-0129，设计 §2.3）。
 * 零数据库与系统 I/O：依次核验禁自环、端点存活、工程叶子禁作管辖源、双工程禁私连协同、
 * 重边与纵横关系正交互斥、supervises 有向子图零环路（带最短确定性 cyclePath）及 level <= 4。
 */

export interface DagNodeLike {
  readonly nodeId: string;
  readonly kind: TopologyNodeKind;
}

export interface DagEdgeLike {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly edgeKind: TopologyEdgeKind;
}

export interface CandidateTopologyEdge {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly edgeKind: TopologyEdgeKind;
}

export interface TopologyEdgeGuardOk {
  readonly ok: true;
  readonly levels: ReadonlyMap<string, number>;
  readonly maxNodeDepth: number;
}

export interface TopologyEdgeGuardRejected {
  readonly ok: false;
  readonly status: AgentTopologyHttpStatus;
  readonly code: AgentTopologyErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown> | undefined;
}

export type TopologyEdgeGuardResult = TopologyEdgeGuardOk | TopologyEdgeGuardRejected;

function buildSupervisesAdjacency(edges: readonly DagEdgeLike[]): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.edgeKind !== "supervises") continue;
    const list = adj.get(edge.fromNodeId);
    if (list === undefined) {
      adj.set(edge.fromNodeId, [edge.toNodeId]);
    } else if (!list.includes(edge.toNodeId)) {
      list.push(edge.toNodeId);
    }
  }
  for (const targets of adj.values()) {
    targets.sort();
  }
  return adj;
}

/**
 * 在有向管辖子图 G_sup 中用确定性 BFS 寻找 start -> target 的最短路径。
 * 找到时返回 [start, ..., target]；不可达时返回 null。
 */
export function findDirectedSupervisesPath(
  edges: readonly DagEdgeLike[],
  startNodeId: string,
  targetNodeId: string,
): string[] | null {
  if (startNodeId === targetNodeId) return [startNodeId];
  const adj = buildSupervisesAdjacency(edges);
  const parent = new Map<string, string | null>([[startNodeId, null]]);
  const queue: string[] = [startNodeId];

  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (current === undefined) continue;
    const neighbors = adj.get(current);
    if (neighbors === undefined) continue;
    for (const next of neighbors) {
      if (parent.has(next)) continue;
      parent.set(next, current);
      if (next === targetNodeId) {
        const path: string[] = [];
        let cursor: string | null | undefined = targetNodeId;
        while (cursor !== null && cursor !== undefined) {
          path.push(cursor);
          cursor = parent.get(cursor);
        }
        path.reverse();
        return path;
      }
      queue.push(next);
    }
  }
  return null;
}

/**
 * 在无环管辖子图上按 Kahn 拓扑序精确计算每个节点的 1-基层级深度 level(x)：
 * in_deg_sup(x) = 0 时 level(x) = 1；否则 level(x) = 1 + max_{p -> x} level(p)。
 * 若传入边集含环（visitedCount < total），返回 { hasCycle: true }。
 */
export function computeTopologyLevels(
  nodeIds: Iterable<string>,
  edges: readonly DagEdgeLike[],
):
  | {
      readonly hasCycle: false;
      readonly levels: Map<string, number>;
      readonly maxNodeDepth: number;
    }
  | { readonly hasCycle: true } {
  const allIds = new Set<string>(nodeIds);
  const supervisesEdges: Array<{ from: string; to: string }> = [];
  for (const edge of edges) {
    if (edge.edgeKind !== "supervises") continue;
    if (!allIds.has(edge.fromNodeId) || !allIds.has(edge.toNodeId)) continue;
    supervisesEdges.push({ from: edge.fromNodeId, to: edge.toNodeId });
  }

  const levels = new Map<string, number>();
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of allIds) {
    levels.set(id, 1);
    inDeg.set(id, 0);
    adj.set(id, []);
  }

  const seenPairs = new Set<string>();
  for (const { from, to } of supervisesEdges) {
    const key = `${from}\u0000${to}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    adj.get(from)?.push(to);
    inDeg.set(to, (inDeg.get(to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDeg) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  let visitedCount = 0;
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    if (u === undefined) continue;
    visitedCount += 1;
    const uLevel = levels.get(u) ?? 1;
    for (const v of adj.get(u) ?? []) {
      const nextLevel = Math.max(levels.get(v) ?? 1, uLevel + 1);
      levels.set(v, nextLevel);
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }

  if (visitedCount < allIds.size) {
    return { hasCycle: true };
  }

  let maxNodeDepth = 0;
  for (const lvl of levels.values()) {
    if (lvl > maxNodeDepth) maxNodeDepth = lvl;
  }
  return { hasCycle: false, levels, maxNodeDepth };
}

export function validateTopologyEdgeAddition(
  liveNodes: readonly DagNodeLike[],
  liveEdges: readonly DagEdgeLike[],
  candidate: CandidateTopologyEdge,
): TopologyEdgeGuardResult {
  const fromId = candidate.fromNodeId.trim();
  const toId = candidate.toNodeId.trim();

  // 1. 禁自环与端点存活
  if (fromId === toId) {
    return {
      ok: false,
      status: 400,
      code: agentTopologyErrorCodes.selfLoopForbidden,
      message: "拓扑节点不能与自身建立连线",
    };
  }

  const nodeById = new Map<string, DagNodeLike>(liveNodes.map((n) => [n.nodeId, n]));
  const fromNode = nodeById.get(fromId);
  const toNode = nodeById.get(toId);
  if (fromNode === undefined || toNode === undefined) {
    return {
      ok: false,
      status: 404,
      code: agentTopologyErrorCodes.notFound,
      message: "连线的起点或终点节点不存在",
    };
  }

  // 2. 工程叶子约束与协同端点约束
  if (candidate.edgeKind === "supervises" && fromNode.kind === "project") {
    return {
      ok: false,
      status: 400,
      code: agentTopologyErrorCodes.projectCannotSupervise,
      message: "在册工程节点严格作为纵向管辖树叶子，不能作为管辖继承边的起点",
    };
  }
  if (
    candidate.edgeKind === "collaborates" &&
    fromNode.kind === "project" &&
    toNode.kind === "project"
  ) {
    return {
      ok: false,
      status: 400,
      code: agentTopologyErrorCodes.invalidCollaborationEndpoints,
      message: "横向平级协同边至少一端须为跨工程职能节点，禁止两个工程节点直接私连",
    };
  }

  const activeEdges = liveEdges.filter(
    (e) => nodeById.has(e.fromNodeId) && nodeById.has(e.toNodeId),
  );

  // 3a. 重边判定（supervises 同向重边；collaborates 同向或反向对称重边）
  const isDuplicate = activeEdges.some((e) => {
    if (e.edgeKind !== candidate.edgeKind) return false;
    if (e.fromNodeId === fromId && e.toNodeId === toId) return true;
    if (candidate.edgeKind === "collaborates" && e.fromNodeId === toId && e.toNodeId === fromId) {
      return true;
    }
    return false;
  });
  if (isDuplicate) {
    return {
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.edgeDuplicate,
      message: "该对节点之间已存在相同类型的拓扑连线",
    };
  }

  if (candidate.edgeKind === "collaborates") {
    // 3b. collaborates 纵横正交互斥：已在 G_sup 存在祖先/后代有向可达路径则禁止再建横向协同边
    const forwardSup = findDirectedSupervisesPath(activeEdges, fromId, toId);
    const reverseSup = forwardSup ?? findDirectedSupervisesPath(activeEdges, toId, fromId);
    if (reverseSup !== null) {
      return {
        ok: false,
        status: 409,
        code: agentTopologyErrorCodes.relationConflict,
        message: "节点间已存在纵向管辖继承关系，不能同时建立横向平级协同边",
      };
    }
    const levelOut = computeTopologyLevels(nodeById.keys(), activeEdges);
    if (levelOut.hasCycle) {
      return {
        ok: false,
        status: 409,
        code: agentTopologyErrorCodes.cycleDetected,
        message: "当前拓扑管辖图存在环路",
      };
    }
    return { ok: true, levels: levelOut.levels, maxNodeDepth: levelOut.maxNodeDepth };
  }

  // 4. supervises 零环路守卫：候选 u -> v 时，若原 G_sup 已有 v -> ... -> u 则形成有向环路
  const pathFromVToU = findDirectedSupervisesPath(activeEdges, toId, fromId);
  if (pathFromVToU !== null) {
    const cyclePath = [fromId, ...pathFromVToU];
    return {
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.cycleDetected,
      message: "新增管辖连线将形成有向环路，违反组织拓扑无环不变量",
      details: { cyclePath },
    };
  }

  const nextEdges: DagEdgeLike[] = [
    ...activeEdges,
    { fromNodeId: fromId, toNodeId: toId, edgeKind: "supervises" },
  ];

  // 3c. supervises 纵横正交互斥：加入 u -> v 后不可使任何已建 collaborates 边两端产生纵向祖先/后代关系
  for (const collab of activeEdges) {
    if (collab.edgeKind !== "collaborates") continue;
    const reaches =
      findDirectedSupervisesPath(nextEdges, collab.fromNodeId, collab.toNodeId) !== null ||
      findDirectedSupervisesPath(nextEdges, collab.toNodeId, collab.fromNodeId) !== null;
    if (reaches) {
      return {
        ok: false,
        status: 409,
        code: agentTopologyErrorCodes.relationConflict,
        message: "新增管辖连线将与既有横向平级协同边产生上下级关系冲突",
      };
    }
  }

  // 5. 最大层级深度守卫：全图任意节点 level(x) <= 4（等价纵向边跳数 <= 3 === STALKER_DEFAULT_MAX_HOPS）
  const levelOut = computeTopologyLevels(nodeById.keys(), nextEdges);
  if (levelOut.hasCycle) {
    return {
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.cycleDetected,
      message: "新增管辖连线将形成有向环路",
    };
  }
  if (levelOut.maxNodeDepth > TOPOLOGY_MAX_NODE_DEPTH) {
    return {
      ok: false,
      status: 409,
      code: agentTopologyErrorCodes.maxDepthExceeded,
      message: `组织拓扑纵向管辖层级最多允许 ${String(TOPOLOGY_MAX_NODE_DEPTH)} 层节点（${String(TOPOLOGY_MAX_EDGE_HOPS)} 跳管辖边）`,
      details: {
        maxNodeDepth: TOPOLOGY_MAX_NODE_DEPTH,
        maxEdgeHops: TOPOLOGY_MAX_EDGE_HOPS,
        attemptedNodeDepth: levelOut.maxNodeDepth,
      },
    };
  }

  return { ok: true, levels: levelOut.levels, maxNodeDepth: levelOut.maxNodeDepth };
}
