import { AgentTopologyError, agentTopologyErrorCodes } from "./codes.ts";
import { executeTopologyDispatch } from "./dispatch.ts";
import { materializeTopologyGraph } from "./graph.ts";
import { computeEffectiveLineage } from "./lineage.ts";
import { createTopologyEdgeInTx, deleteTopologyEdgeInTx } from "./mutations-edges.ts";
import {
  createFunctionalNode,
  deleteFunctionalNode,
  updateFunctionalNode,
  type MutateNodeOutcome,
} from "./mutations-nodes.ts";
import type {
  CreateTopologyEdgeInput,
  CreateTopologyNodeInput,
  DispatchTopologyTaskInput,
  GetAgentTopologyResponse,
  TopologyDispatchResult,
  TopologyEdgeView,
  TopologyLineageView,
  UpdateTopologyNodeInput,
} from "./schemas.ts";
import {
  createAgentTopologyContext,
  resolveAgentTopologyDeps,
  type AgentTopologyCaller,
  type AgentTopologyContext,
  type AgentTopologyDeps,
  type AgentTopologyInspectionHit,
} from "./shared.ts";

/**
 * 组织拓扑模块薄用例门面（2026-12-11 T-0129，铁律 8：service.ts <= 300 行）。
 * 全图组装在 graph.ts，节点与连线事务在 mutations.ts，血缘推导在 lineage.ts，受控派单在 dispatch.ts。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type { MutateNodeOutcome };

export interface AgentTopologyService {
  getTopology(): Promise<GetAgentTopologyResponse>;
  createNode(
    actorId: string,
    input: CreateTopologyNodeInput,
    traceId?: string | undefined,
  ): Promise<MutateNodeOutcome>;
  updateNode(
    actorId: string,
    nodeId: string,
    input: UpdateTopologyNodeInput,
    traceId?: string | undefined,
  ): Promise<MutateNodeOutcome>;
  deleteNode(
    actorId: string,
    nodeId: string,
    traceId?: string | undefined,
  ): Promise<{ ok: true; removedEdgeCount: number }>;
  createEdge(
    actorId: string,
    input: CreateTopologyEdgeInput,
    traceId?: string | undefined,
  ): Promise<TopologyEdgeView>;
  deleteEdge(actorId: string, edgeId: string, traceId?: string | undefined): Promise<{ ok: true }>;
  getProjectLineage(caller: AgentTopologyCaller, projectId: string): Promise<TopologyLineageView>;
  getNodeLineage(caller: AgentTopologyCaller, nodeId: string): Promise<TopologyLineageView>;
  dispatchTask(
    caller: AgentTopologyCaller,
    input: DispatchTopologyTaskInput,
    traceId?: string | undefined,
  ): Promise<{
    dispatch: TopologyDispatchResult;
    hits: readonly AgentTopologyInspectionHit[];
  }>;
}

async function assertProjectLineagePermission(
  ctx: AgentTopologyContext,
  caller: AgentTopologyCaller,
  projectId: string,
): Promise<void> {
  if (!(await ctx.deps.projects.projectExists(projectId))) {
    throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这个工程");
  }
  if (caller.isAdmin) return;
  if (await ctx.deps.projects.isProjectAdmin(projectId, caller.id)) return;
  if (await ctx.deps.projects.canEditProject(caller, projectId)) {
    throw new AgentTopologyError(
      403,
      agentTopologyErrorCodes.forbidden,
      "只有系统管理员或本工程管理员能查看工程组织拓扑血缘",
    );
  }
  throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这个工程");
}

export function createAgentTopologyService(input: AgentTopologyDeps): AgentTopologyService {
  const deps = resolveAgentTopologyDeps(input);
  const ctx = createAgentTopologyContext(deps);

  return {
    async getTopology() {
      const graph = await materializeTopologyGraph(ctx);
      return { nodes: [...graph.nodes], edges: [...graph.edges], summary: graph.summary };
    },

    createNode: (actorId, body, traceId) => createFunctionalNode(ctx, actorId, body, traceId),
    updateNode: (actorId, nodeId, patch, traceId) =>
      updateFunctionalNode(ctx, actorId, nodeId, patch, traceId),
    deleteNode: (actorId, nodeId, traceId) => deleteFunctionalNode(ctx, actorId, nodeId, traceId),
    createEdge: (actorId, body, traceId) => createTopologyEdgeInTx(ctx, actorId, body, traceId),
    deleteEdge: (actorId, edgeId, traceId) => deleteTopologyEdgeInTx(ctx, actorId, edgeId, traceId),

    async getProjectLineage(caller, projectId) {
      await assertProjectLineagePermission(ctx, caller, projectId);
      const graph = await materializeTopologyGraph(ctx);
      const lineage = computeEffectiveLineage(graph, `project:${projectId}`);
      if (lineage === undefined) {
        throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这个工程");
      }
      return lineage;
    },

    async getNodeLineage(caller, rawNodeId) {
      const nodeId = rawNodeId.trim();
      if (nodeId.startsWith("project:")) {
        const projectId = nodeId.slice("project:".length);
        if (!UUID_RE.test(projectId)) {
          throw new AgentTopologyError(
            400,
            agentTopologyErrorCodes.invalidRequest,
            "工程节点标识格式不合法",
          );
        }
        await assertProjectLineagePermission(ctx, caller, projectId);
      } else if (nodeId.startsWith("func:")) {
        if (!caller.isAdmin) {
          throw new AgentTopologyError(
            403,
            agentTopologyErrorCodes.forbidden,
            "只有系统管理员能查看跨工程职能节点血缘",
          );
        }
      } else {
        throw new AgentTopologyError(
          400,
          agentTopologyErrorCodes.invalidRequest,
          "未知的拓扑节点标识前缀",
        );
      }

      const graph = await materializeTopologyGraph(ctx);
      const lineage = computeEffectiveLineage(graph, nodeId);
      if (lineage === undefined) {
        throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这个拓扑节点");
      }
      return lineage;
    },

    async dispatchTask(caller, body, traceId) {
      const graph = await materializeTopologyGraph(ctx);
      return executeTopologyDispatch(ctx, graph, caller, body, traceId);
    },
  };
}
