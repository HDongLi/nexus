import { computeTopologyLevels } from "./dag.ts";
import type { LiveTopologyGraph } from "./lineage.ts";
import {
  FUNCTIONAL_ROLE_PRIORITY,
  type FunctionalTopologyNodeView,
  type ProjectTopologyNodeView,
  type TopologyEdgeView,
  type TopologyNodeView,
  type TopologySummaryView,
} from "./schemas.ts";
import {
  toEdgeView,
  toFunctionalNodeView,
  type AgentTopologyContext,
  type TopologyStalkerItemFact,
} from "./shared.ts";

/**
 * 全系统组织拓扑图实时物化组装器与 Stalker 三项确定性计数聚合（2026-12-11 T-0129，设计 §2.1）。
 */

export interface ProjectStalkerCounts {
  activeStalkerCount: number;
  overdueCount: number;
  pendingBallCount: number;
}

/**
 * 严格按 design.md §2.1 写死的三项 Stalker 计数聚合谓词：
 * - activeStalkerCount: !isTerminal
 * - overdueCount: !isTerminal && status === "expired"
 * - pendingBallCount: !isTerminal && status !== "expired" && ballKind in {"project_admin", "system_admin", "submitter"}
 */
export function aggregateStalkerCountsByProject(
  items: readonly TopologyStalkerItemFact[],
): Map<string, ProjectStalkerCounts> {
  const byProject = new Map<string, ProjectStalkerCounts>();
  for (const item of items) {
    if (item.projectId === null || item.isTerminal) continue;
    let bucket = byProject.get(item.projectId);
    if (bucket === undefined) {
      bucket = { activeStalkerCount: 0, overdueCount: 0, pendingBallCount: 0 };
      byProject.set(item.projectId, bucket);
    }
    bucket.activeStalkerCount += 1;
    if (item.status === "expired") {
      bucket.overdueCount += 1;
    } else if (
      item.ballKind === "project_admin" ||
      item.ballKind === "system_admin" ||
      item.ballKind === "submitter"
    ) {
      bucket.pendingBallCount += 1;
    }
  }
  return byProject;
}

export async function materializeTopologyGraph(
  ctx: AgentTopologyContext,
): Promise<LiveTopologyGraph & { readonly summary: TopologySummaryView }> {
  const { deps } = ctx;
  const [funcRows, edgeRows, projectFacts, categoriesByProject, activeStalkerItems] =
    await Promise.all([
      deps.repo.listNodes(deps.db),
      deps.repo.listEdges(deps.db),
      deps.projects.listAllProjects(),
      deps.portal.listProjectCategories(),
      deps.stalker.listActiveItems(),
    ]);

  const queueCounts = new Map<string, number>(
    await Promise.all(
      projectFacts.map(
        async (proj) => [proj.id, await deps.queue.countOpenTasks(proj.id)] as const,
      ),
    ),
  );
  const stalkerCounts = aggregateStalkerCountsByProject(activeStalkerItems);

  const liveNodeIdSet = new Set<string>();
  for (const row of funcRows) liveNodeIdSet.add(row.id);
  for (const proj of projectFacts) liveNodeIdSet.add(`project:${proj.id}`);

  // 自动剔除已删除工程留下的悬挂边（design.md §1.1）
  const liveEdges: TopologyEdgeView[] = edgeRows
    .filter((edge) => liveNodeIdSet.has(edge.fromNodeId) && liveNodeIdSet.has(edge.toNodeId))
    .map(toEdgeView);

  const levelCalc = computeTopologyLevels(liveNodeIdSet, liveEdges);
  const levels = levelCalc.hasCycle ? new Map<string, number>() : levelCalc.levels;

  const funcNodes: FunctionalTopologyNodeView[] = funcRows.map((row) =>
    toFunctionalNodeView(row, Math.min(4, levels.get(row.id) ?? 1)),
  );
  funcNodes.sort((a, b) => {
    const prioDiff =
      FUNCTIONAL_ROLE_PRIORITY[a.functionalRole] - FUNCTIONAL_ROLE_PRIORITY[b.functionalRole];
    if (prioDiff !== 0) return prioDiff;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    const nameDiff = a.name.localeCompare(b.name, "zh-CN");
    return nameDiff !== 0 ? nameDiff : a.nodeId.localeCompare(b.nodeId);
  });

  const projectNodes: ProjectTopologyNodeView[] = projectFacts.map((proj) => {
    const nodeId = `project:${proj.id}`;
    const counts = stalkerCounts.get(proj.id);
    const display = proj.displayName.trim();
    return {
      nodeId,
      kind: "project",
      projectId: proj.id,
      slug: proj.slug,
      name: display.length > 0 ? display : proj.slug,
      avatar: proj.avatar,
      swimlane: "bottom_project",
      domainCategory: categoriesByProject.get(proj.id) ?? "",
      enabled: true,
      level: Math.min(4, levels.get(nodeId) ?? 1),
      openQueueCount: queueCounts.get(proj.id) ?? 0,
      activeStalkerCount: counts?.activeStalkerCount ?? 0,
      pendingBallCount: counts?.pendingBallCount ?? 0,
      overdueCount: counts?.overdueCount ?? 0,
      createdAt: proj.createdAt.toISOString(),
      updatedAt: proj.updatedAt.toISOString(),
    };
  });
  projectNodes.sort((a, b) => {
    const catDiff = a.domainCategory.localeCompare(b.domainCategory, "zh-CN");
    if (catDiff !== 0) return catDiff;
    const nameDiff = a.name.localeCompare(b.name, "zh-CN");
    return nameDiff !== 0 ? nameDiff : a.slug.localeCompare(b.slug);
  });

  const nodes: TopologyNodeView[] = [...funcNodes, ...projectNodes];
  const nodesById = new Map<string, TopologyNodeView>(nodes.map((n) => [n.nodeId, n]));

  let supervisesEdgeCount = 0;
  let collaboratesEdgeCount = 0;
  for (const edge of liveEdges) {
    if (edge.edgeKind === "supervises") supervisesEdgeCount += 1;
    else collaboratesEdgeCount += 1;
  }
  let currentMaxNodeDepth = 0;
  for (const node of nodes) {
    if (node.level > currentMaxNodeDepth) currentMaxNodeDepth = node.level;
  }

  const summary: TopologySummaryView = {
    functionalNodeCount: funcNodes.length,
    enabledFunctionalNodeCount: funcNodes.filter((n) => n.enabled).length,
    projectNodeCount: projectNodes.length,
    supervisesEdgeCount,
    collaboratesEdgeCount,
    currentMaxNodeDepth,
    maxAllowedNodeDepth: 4,
    maxAllowedEdgeHops: 3,
    residentProcessCount: 0,
  };

  return { nodes, nodesById, edges: liveEdges, summary };
}
