import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { AgentTopologyError, agentTopologyErrorCodes } from "./codes.ts";
import {
  agentTopologyContract,
  createAgentTopologyEdgeRoute,
  createAgentTopologyNodeRoute,
  deleteAgentTopologyEdgeRoute,
  deleteAgentTopologyNodeRoute,
  dispatchAgentTopologyTaskRoute,
  getAgentTopologyRoute,
  getNodeAgentTopologyLineageRoute,
  getProjectAgentTopologyLineageRoute,
  updateAgentTopologyNodeRoute,
} from "./routes.ts";
import { createAgentTopologyService, type AgentTopologyService } from "./service.ts";
import type { AgentTopologyCaller, AgentTopologyDeps } from "./shared.ts";

/**
 * 零常驻进程声明式全系统职能 Agent 组织拓扑模块唯一出口（2026-12-11 T-0129，铁律 3、设计 §4）。
 * nodes/{nodeId}/lineage 严格排在 nodes/{nodeId} 之前。
 */

export interface AgentTopologyModule {
  readonly bindings: readonly AnyRouteBinding[];
  readonly service: AgentTopologyService;
}

export function createAgentTopologyModule(deps: AgentTopologyDeps): AgentTopologyModule {
  const service = createAgentTopologyService(deps);

  const callerOf = (c: Context<AppEnv>): AgentTopologyCaller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const actorIdOf = (c: Context<AppEnv>): string => requireUser(c).id;
  const traceIdOf = (c: Context<AppEnv>): string => c.get("requestId");

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof AgentTopologyError) {
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  return {
    service,
    bindings: [
      bind(getAgentTopologyRoute, async (c) =>
        guardError(c, async () => c.json(await service.getTopology(), 200)),
      ),
      bind(dispatchAgentTopologyTaskRoute, async (c) =>
        guardError(c, async () => {
          const out = await service.dispatchTask(callerOf(c), c.req.valid("json"), traceIdOf(c));
          const body = {
            dispatch: out.dispatch,
            ...(out.hits.length > 0 ? { inspection: { hits: [...out.hits] } } : {}),
          };
          return c.json(body, out.dispatch.deduplicated ? 200 : 201);
        }),
      ),
      bind(createAgentTopologyEdgeRoute, async (c) =>
        guardError(c, async () => {
          const edge = await service.createEdge(actorIdOf(c), c.req.valid("json"), traceIdOf(c));
          return c.json({ edge }, 201);
        }),
      ),
      bind(deleteAgentTopologyEdgeRoute, async (c) =>
        guardError(c, async () =>
          c.json(
            await service.deleteEdge(actorIdOf(c), c.req.valid("param").edgeId, traceIdOf(c)),
            200,
          ),
        ),
      ),
      bind(getProjectAgentTopologyLineageRoute, async (c) =>
        guardError(c, async () => {
          const lineage = await service.getProjectLineage(
            callerOf(c),
            c.req.valid("param").projectId,
          );
          return c.json({ lineage }, 200);
        }),
      ),
      bind(createAgentTopologyNodeRoute, async (c) =>
        guardError(c, async () => {
          const out = await service.createNode(actorIdOf(c), c.req.valid("json"), traceIdOf(c));
          return c.json(
            {
              node: out.node,
              ...(out.hits.length > 0 ? { inspection: { hits: [...out.hits] } } : {}),
            },
            201,
          );
        }),
      ),
      bind(getNodeAgentTopologyLineageRoute, async (c) =>
        guardError(c, async () => {
          const lineage = await service.getNodeLineage(callerOf(c), c.req.valid("param").nodeId);
          return c.json({ lineage }, 200);
        }),
      ),
      bind(updateAgentTopologyNodeRoute, async (c) =>
        guardError(c, async () => {
          const out = await service.updateNode(
            actorIdOf(c),
            c.req.valid("param").nodeId,
            c.req.valid("json"),
            traceIdOf(c),
          );
          return c.json(
            {
              node: out.node,
              ...(out.hits.length > 0 ? { inspection: { hits: [...out.hits] } } : {}),
            },
            200,
          );
        }),
      ),
      bind(deleteAgentTopologyNodeRoute, async (c) =>
        guardError(c, async () =>
          c.json(
            await service.deleteNode(actorIdOf(c), c.req.valid("param").nodeId, traceIdOf(c)),
            200,
          ),
        ),
      ),
    ],
  };
}

export {
  AgentTopologyError,
  agentTopologyContract,
  agentTopologyErrorCodes,
  createAgentTopologyEdgeRoute,
  createAgentTopologyNodeRoute,
  deleteAgentTopologyEdgeRoute,
  deleteAgentTopologyNodeRoute,
  dispatchAgentTopologyTaskRoute,
  getAgentTopologyRoute,
  getNodeAgentTopologyLineageRoute,
  getProjectAgentTopologyLineageRoute,
  updateAgentTopologyNodeRoute,
};
export type { AgentTopologyErrorCode, AgentTopologyHttpStatus } from "./codes.ts";
export {
  computeTopologyLevels,
  findDirectedSupervisesPath,
  validateTopologyEdgeAddition,
  type CandidateTopologyEdge,
  type DagEdgeLike,
  type DagNodeLike,
  type TopologyEdgeGuardOk,
  type TopologyEdgeGuardRejected,
  type TopologyEdgeGuardResult,
} from "./dag.ts";
export {
  compileTopologyDispatchText,
  resolveTopologyDispatchDeadline,
  resolveTopologyDispatchEdge,
  validateTopologySpeechAct,
  type ResolvedDispatchDeadline,
  type ResolvedDispatchEdge,
} from "./dispatch.ts";
export {
  AGENT_TOPOLOGY_SOURCE,
  EDGE_CREATED,
  EDGE_DELETED,
  NODE_CREATED,
  NODE_DELETED,
  NODE_UPDATED,
  TASK_DISPATCHED,
  agentTopologyEventNames,
  payloadSchemas,
  type AgentTopologyEventName,
  type EdgeCreatedPayload,
  type EdgeDeletedPayload,
  type NodeCreatedPayload,
  type NodeDeletedPayload,
  type NodeUpdatedPayload,
  type TaskDispatchedPayload,
} from "./events.ts";
export {
  compareFunctionalNodesForLineage,
  computeEffectiveLineage,
  formatCharterBlock,
  type LiveTopologyGraph,
} from "./lineage.ts";
export {
  createAgentTopologyRepo,
  type AgentTopologyNodePatch,
  type AgentTopologyRepo,
} from "./repo.ts";
export {
  agentTopologyEdges,
  agentTopologyNodes,
  type AgentTopologyEdgeRow,
  type AgentTopologyNodeRow,
  type NewAgentTopologyEdgeRow,
  type NewAgentTopologyNodeRow,
} from "./schema.ts";
export {
  FUNCTIONAL_ROLES,
  FUNCTIONAL_ROLE_LABELS,
  FUNCTIONAL_ROLE_PRIORITY,
  RESPONSE_SLA_SECONDS_MAX,
  RESPONSE_SLA_SECONDS_MIN,
  TOPOLOGY_EDGE_KINDS,
  TOPOLOGY_MAX_EDGE_HOPS,
  TOPOLOGY_MAX_NODE_DEPTH,
  TOPOLOGY_NODE_KINDS,
  TOPOLOGY_SWIMLANES,
  createTopologyEdgeRequest,
  createTopologyNodeRequest,
  dispatchTopologyTaskRequest,
  dispatchTopologyTaskResponse,
  domainCategorySchema,
  functionalRoleSchema,
  functionalTopologyNodeSchema,
  getAgentTopologyResponse,
  getTopologyLineageResponse,
  projectTopologyNodeSchema,
  responseSlaSecondsSchema,
  swimlaneForFunctionalRole,
  topologyDispatchResultSchema,
  topologyEdgeKindSchema,
  topologyEdgeViewSchema,
  topologyLineageViewSchema,
  topologyNodeViewSchema,
  topologySummarySchema,
  updateTopologyNodeRequest,
  type CreateTopologyEdgeInput,
  type CreateTopologyNodeInput,
  type DispatchPriority,
  type DispatchTopologyTaskInput,
  type FunctionalRole,
  type FunctionalTopologyNodeView,
  type GetAgentTopologyResponse,
  type ProjectTopologyNodeView,
  type TopologyDispatchResult,
  type TopologyEdgeKind,
  type TopologyEdgeView,
  type TopologyLineageAncestor,
  type TopologyLineageView,
  type TopologyNodeKind,
  type TopologyNodeView,
  type TopologyPeerCollaborator,
  type TopologySummaryView,
  type TopologySwimlane,
  type UpdateTopologyNodeInput,
} from "./schemas.ts";
export {
  createAgentTopologyService,
  type AgentTopologyService,
  type MutateNodeOutcome,
} from "./service.ts";
export { aggregateStalkerCountsByProject, type ProjectStalkerCounts } from "./graph.ts";
export {
  ZERO_PROJECT_ID,
  type AgentTopologyCaller,
  type AgentTopologyDeps,
  type AgentTopologyEnqueueOutcome,
  type AgentTopologyEnqueueRequest,
  type AgentTopologyInspection,
  type AgentTopologyInspectionHit,
  type AgentTopologyInspectionResult,
  type AgentTopologyLog,
  type AgentTopologyPortalPort,
  type AgentTopologyProjectsPort,
  type AgentTopologyQueuePort,
  type AgentTopologyStalkerPort,
  type TopologyProjectFact,
  type TopologyStalkerItemFact,
} from "./shared.ts";
