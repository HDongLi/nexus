import { bind, fail, requireUser, type AnyRouteBinding } from "@nexus/http-kit";
import { OntologyError, ontologyErrorCodes } from "./codes.ts";
import {
  getOntologyObjectRoute,
  getOntologySummaryRoute,
  listOntologyObjectsRoute,
  ontologyContract,
} from "./routes.ts";
import { createOntologyService, type OntologyService } from "./service.ts";
import type { OntologyCaller, OntologyDeps } from "./shared.ts";

/**
 * 企业纯粹客观语义本体（Is）模块唯一出口（2026-12-12 T-0134，铁律 3、设计 §2.2）。
 * 静态路径 summary、objects 严格排在参数路径 objects/{objectType}/{objectId} 之前。
 */

export interface OntologyModule {
  bindings: readonly AnyRouteBinding[];
  service: OntologyService;
}

type RequestContext = Parameters<typeof requireUser>[0];

const OBJECT_NOT_FOUND_MESSAGE = "没有找到该客观本体实体";

export function createOntologyModule(deps: OntologyDeps): OntologyModule {
  const service = createOntologyService(deps);

  const callerOf = (c: RequestContext): OntologyCaller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });

  const guardError = async <T>(c: RequestContext, run: () => Promise<T>): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof OntologyError) {
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  return {
    service,
    bindings: [
      bind(getOntologySummaryRoute, async (c) =>
        guardError(c, async () => c.json(await service.getSummary(callerOf(c)), 200)),
      ),
      bind(listOntologyObjectsRoute, async (c) =>
        guardError(c, async () =>
          c.json(await service.listObjects(callerOf(c), c.req.valid("query")), 200),
        ),
      ),
      bind(getOntologyObjectRoute, async (c) =>
        guardError(c, async () => {
          const { objectType, objectId } = c.req.valid("param");
          const found = await service.getObject(callerOf(c), objectType, objectId);
          if (found === undefined) {
            return fail(c, 404, ontologyErrorCodes.objectNotFound, OBJECT_NOT_FOUND_MESSAGE);
          }
          return c.json(found, 200);
        }),
      ),
    ],
  };
}

export {
  OntologyError,
  getOntologyObjectRoute,
  getOntologySummaryRoute,
  listOntologyObjectsRoute,
  ontologyContract,
  ontologyErrorCodes,
};
export type { OntologyErrorCode, OntologyErrorStatus } from "./codes.ts";
export { createOntologyProjector, type OntologyProjector } from "./projector.ts";
export {
  planOntologyProjection,
  type OntologyProjectionPlan,
  type PlaceholderObjectCommand,
  type RetireEndpointEdgesCommand,
  type SyncGlobalBindingsCommand,
  type UpsertEdgeCommand,
  type UpsertObjectCommand,
} from "./projector-rules.ts";
export { createOntologyRepo, type OntologyRepo, type OntologyVisibilityScope } from "./repo.ts";
export { createOntologyQueriesRepo, type OntologyQueriesRepo } from "./repo-queries.ts";
export {
  ontologyCursors,
  ontologyEdges,
  ontologyObjectSnapshots,
  ontologyObjects,
  type NewOntologyCursorRow,
  type NewOntologyEdgeRow,
  type NewOntologyObjectRow,
  type NewOntologyObjectSnapshotRow,
  type OntologyCursorRow,
  type OntologyEdgeRow,
  type OntologyObjectRow,
  type OntologyObjectSnapshotRow,
} from "./schema.ts";
export {
  canonicalJson,
  createEmptyByObjectType,
  createEmptyByRelation,
  createEmptyOntologySummary,
  getOntologyObjectParams,
  getOntologyObjectResponse,
  getOntologySummaryResponse,
  listOntologyObjectsQuery,
  listOntologyObjectsResponse,
  ontologyAttributesSchema,
  ontologyByObjectTypeSchema,
  ontologyByRelationSchema,
  ontologyLifecycleCountsSchema,
  ontologyNeighborEdgeViewSchema,
  ontologyNeighborSummarySchema,
  ontologyObjectViewSchema,
  ontologySnapshotViewSchema,
  toOntologyNeighborEdgeView,
  toOntologyObjectView,
  toOntologySnapshotView,
  type GetOntologyObjectParams,
  type ListOntologyObjectsQuery,
  type OntologyLifecycleCounts,
  type OntologyNeighborEdgeView,
  type OntologyNeighborSummary,
  type OntologyObjectDetailView,
  type OntologyObjectView,
  type OntologySnapshotView,
  type OntologySummaryView,
} from "./schemas.ts";
export { createOntologyService, type OntologyService } from "./service.ts";
export {
  DEFAULT_ONTOLOGY_TUNING,
  ONTOLOGY_CONSUMER_NAME,
  resolveOntologyDeps,
  type OntologyCaller,
  type OntologyDeps,
  type OntologyLog,
  type OntologyTuning,
  type ResolvedOntologyDeps,
} from "./shared.ts";
