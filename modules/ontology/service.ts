import { tryFormatOntologyUri, type OntologyObjectType } from "@nexus/ontology";
import { createOntologyProjector } from "./projector.ts";
import type { OntologyVisibilityScope } from "./repo-queries.ts";
import type {
  ListOntologyObjectsQuery,
  OntologyObjectDetailView,
  OntologyObjectView,
  OntologySummaryView,
} from "./schemas.ts";
import {
  ONTOLOGY_CONSUMER_NAME,
  resolveOntologyDeps,
  type OntologyCaller,
  type OntologyDeps,
} from "./shared.ts";

/**
 * 企业纯粹客观语义本体（Is）只读用例与游标生命周期门面（2026-12-12 T-0134，铁律 8：service.ts <= 300 行）。
 * 严守休谟法则：仅提供客观延续体与 O2O 关系图的只读查询和游标物化，零权限白名单、零拦截裁决、零写控制入口。
 */

export interface OntologyService {
  getSummary(caller: OntologyCaller): Promise<OntologySummaryView>;
  listObjects(
    caller: OntologyCaller,
    query: ListOntologyObjectsQuery,
  ): Promise<{ items: OntologyObjectView[] }>;
  getObject(
    caller: OntologyCaller,
    objectType: OntologyObjectType,
    objectId: string,
  ): Promise<OntologyObjectDetailView | undefined>;
  syncNow(): Promise<void>;
  start(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createOntologyService(input: OntologyDeps): OntologyService {
  const deps = resolveOntologyDeps(input);
  const projector = createOntologyProjector(deps);
  let started = false;
  let stopping = false;

  async function resolveVisibilityScope(caller: OntologyCaller): Promise<OntologyVisibilityScope> {
    if (caller.isAdmin) return { kind: "all" };
    const editableProjectIds = await deps.listEditableProjectIds(caller);
    if (editableProjectIds.length === 0) return { kind: "none" };
    return { kind: "projects", projectIds: editableProjectIds };
  }

  return {
    async getSummary(caller) {
      await projector.catchUp();
      const scope = await resolveVisibilityScope(caller);
      return deps.repo.querySummary(deps.db, ONTOLOGY_CONSUMER_NAME, scope);
    },

    async listObjects(caller, query) {
      await projector.catchUp();
      const scope = await resolveVisibilityScope(caller);
      const items = await deps.repo.queryObjects(deps.db, scope, query);
      return { items };
    },

    async getObject(caller, objectType, objectId) {
      await projector.catchUp();
      const uri = tryFormatOntologyUri(objectType, objectId);
      if (uri === null) return undefined;
      const scope = await resolveVisibilityScope(caller);
      return deps.repo.queryObjectDetail(deps.db, scope, uri);
    },

    async syncNow() {
      await projector.catchUp();
    },

    async start() {
      if (started || stopping) return;
      started = true;
      await projector.catchUp();
      projector.start();
    },

    async whenIdle() {
      await projector.whenIdle();
    },

    async shutdown() {
      if (stopping) return;
      stopping = true;
      await projector.shutdown();
    },
  };
}
