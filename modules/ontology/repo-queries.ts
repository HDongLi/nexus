import type { Executor } from "@nexus/db";
import { isOntologyObjectType, isOntologyRelation } from "@nexus/ontology";
import { and, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import {
  ontologyCursors,
  ontologyEdges,
  ontologyObjectSnapshots,
  ontologyObjects,
} from "./schema.ts";
import {
  createEmptyOntologySummary,
  toOntologyNeighborEdgeView,
  toOntologyObjectView,
  toOntologySnapshotView,
  type ListOntologyObjectsQuery,
  type OntologyObjectDetailView,
  type OntologyObjectView,
  type OntologySummaryView,
} from "./schemas.ts";

/**
 * 客观语义本体只读聚合、列表筛选与一跳 O2O 邻居图查询仓储（2026-12-12 T-0134，设计 §2.2.3）。
 * 文件名严格遵守 dependency-cruiser `repo|repo-[a-z0-9]+` 仓储命名铁律。
 */

export type OntologyVisibilityScope =
  | { readonly kind: "all" }
  | { readonly kind: "none" }
  | { readonly kind: "projects"; readonly projectIds: readonly string[] };

const SNAPSHOT_HISTORY_LIMIT = 100;

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function sqlUuidInList(columnExpr: SQL, ids: readonly string[]): SQL {
  const params = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`${columnExpr} IN (${params})`;
}

function visibleObjectPredicateForColumn(
  uriExpr: SQL,
  projectIdExpr: SQL,
  projectIds: readonly string[],
): SQL {
  return sql`(
    ${sqlUuidInList(projectIdExpr, projectIds)}
    OR (
      ${projectIdExpr} IS NULL
      AND EXISTS (
        SELECT 1
        FROM "ontology_edges" AS "ve"
        INNER JOIN "ontology_objects" AS "vp"
          ON "vp"."uri" = CASE
            WHEN "ve"."from_uri" = ${uriExpr} THEN "ve"."to_uri"
            ELSE "ve"."from_uri"
          END
        WHERE ("ve"."from_uri" = ${uriExpr} OR "ve"."to_uri" = ${uriExpr})
          AND ${sqlUuidInList(sql`"vp"."project_id"`, projectIds)}
      )
    )
  )`;
}

function isUriVisibleSql(uriExpr: SQL, projectIds: readonly string[]): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM "ontology_objects" AS "vo"
    WHERE "vo"."uri" = ${uriExpr}
      AND ${visibleObjectPredicateForColumn(sql`"vo"."uri"`, sql`"vo"."project_id"`, projectIds)}
  )`;
}

function visibleObjectWhere(scope: OntologyVisibilityScope): SQL | undefined {
  if (scope.kind === "all") return undefined;
  if (scope.kind === "none" || scope.projectIds.length === 0) return sql`false`;
  return visibleObjectPredicateForColumn(
    sql`${ontologyObjects.uri}`,
    sql`${ontologyObjects.projectId}`,
    scope.projectIds,
  );
}

function visibleEdgeWhere(scope: OntologyVisibilityScope): SQL | undefined {
  if (scope.kind === "all") return undefined;
  if (scope.kind === "none" || scope.projectIds.length === 0) return sql`false`;
  const ids = scope.projectIds;
  return and(
    sql`(${ontologyEdges.projectId} IS NULL OR ${sqlUuidInList(sql`${ontologyEdges.projectId}`, ids)})`,
    isUriVisibleSql(sql`${ontologyEdges.fromUri}`, ids),
    isUriVisibleSql(sql`${ontologyEdges.toUri}`, ids),
  );
}

export interface OntologyQueriesRepo {
  querySummary(
    executor: Executor,
    consumer: string,
    scope: OntologyVisibilityScope,
  ): Promise<OntologySummaryView>;
  queryObjects(
    executor: Executor,
    scope: OntologyVisibilityScope,
    filter: ListOntologyObjectsQuery,
  ): Promise<OntologyObjectView[]>;
  queryObjectDetail(
    executor: Executor,
    scope: OntologyVisibilityScope,
    uri: string,
  ): Promise<OntologyObjectDetailView | undefined>;
}

export function createOntologyQueriesRepo(): OntologyQueriesRepo {
  return {
    async querySummary(executor, consumer, scope) {
      const [cursorRow] = await executor
        .select({ lastEventId: ontologyCursors.lastEventId })
        .from(ontologyCursors)
        .where(eq(ontologyCursors.consumer, consumer))
        .limit(1);
      const lastProjectedEventId = cursorRow?.lastEventId ?? 0;
      const summary = createEmptyOntologySummary(lastProjectedEventId);

      if (scope.kind === "none" || (scope.kind === "projects" && scope.projectIds.length === 0)) {
        return summary;
      }

      const objVis = visibleObjectWhere(scope);
      const objCounts = await executor
        .select({
          objectType: ontologyObjects.objectType,
          lifecycleState: ontologyObjects.lifecycleState,
          count: sql<number>`count(*)::int`,
        })
        .from(ontologyObjects)
        .where(objVis)
        .groupBy(ontologyObjects.objectType, ontologyObjects.lifecycleState);

      for (const row of objCounts) {
        if (!isOntologyObjectType(row.objectType)) continue;
        const c = Number(row.count);
        if (row.lifecycleState === "active") {
          summary.byObjectType[row.objectType].active += c;
          summary.activeObjects += c;
        } else if (row.lifecycleState === "retired") {
          summary.byObjectType[row.objectType].retired += c;
          summary.retiredObjects += c;
        }
        summary.totalObjects += c;
      }

      const edgeVis = visibleEdgeWhere(scope);
      const edgeCounts = await executor
        .select({
          relation: ontologyEdges.relation,
          count: sql<number>`count(*)::int`,
        })
        .from(ontologyEdges)
        .where(and(eq(ontologyEdges.lifecycleState, "active"), edgeVis))
        .groupBy(ontologyEdges.relation);

      for (const row of edgeCounts) {
        if (!isOntologyRelation(row.relation)) continue;
        const c = Number(row.count);
        summary.byRelation[row.relation] += c;
        summary.totalActiveEdges += c;
      }

      return summary;
    },

    async queryObjects(executor, scope, filter) {
      if (scope.kind === "none" || (scope.kind === "projects" && scope.projectIds.length === 0)) {
        return [];
      }

      const conditions: (SQL | undefined)[] = [visibleObjectWhere(scope)];
      if (filter.objectType !== undefined) {
        conditions.push(eq(ontologyObjects.objectType, filter.objectType));
      }
      if (filter.lifecycleState !== undefined) {
        conditions.push(eq(ontologyObjects.lifecycleState, filter.lifecycleState));
      }
      if (filter.projectId !== undefined) {
        conditions.push(eq(ontologyObjects.projectId, filter.projectId));
      }
      if (filter.relation !== undefined) {
        const edgeScopeGuard =
          scope.kind === "all"
            ? sql`true`
            : and(
                sql`("re"."project_id" IS NULL OR ${sqlUuidInList(sql`"re"."project_id"`, scope.projectIds)})`,
                isUriVisibleSql(sql`"re"."from_uri"`, scope.projectIds),
                isUriVisibleSql(sql`"re"."to_uri"`, scope.projectIds),
              );
        conditions.push(sql`EXISTS (
          SELECT 1
          FROM "ontology_edges" AS "re"
          WHERE ("re"."from_uri" = ${ontologyObjects.uri} OR "re"."to_uri" = ${ontologyObjects.uri})
            AND "re"."relation" = ${filter.relation}
            AND "re"."lifecycle_state" = 'active'
            AND ${edgeScopeGuard}
        )`);
      }

      const trimmedQ = filter.q?.trim() ?? "";
      if (trimmedQ.length > 0) {
        const pattern = `%${escapeLikePattern(trimmedQ)}%`;
        conditions.push(
          or(
            ilike(ontologyObjects.uri, pattern),
            ilike(ontologyObjects.title, pattern),
            ilike(ontologyObjects.subtitle, pattern),
            ilike(ontologyObjects.objectId, pattern),
          ),
        );
      }

      const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
      const rows = await executor
        .select()
        .from(ontologyObjects)
        .where(and(...conditions))
        .orderBy(desc(ontologyObjects.updatedAt), ontologyObjects.uri)
        .limit(limit);

      return rows.map(toOntologyObjectView);
    },

    async queryObjectDetail(executor, scope, uri) {
      if (scope.kind === "none" || (scope.kind === "projects" && scope.projectIds.length === 0)) {
        return undefined;
      }

      const [objectRow] = await executor
        .select()
        .from(ontologyObjects)
        .where(and(eq(ontologyObjects.uri, uri), visibleObjectWhere(scope)))
        .limit(1);
      if (objectRow === undefined) return undefined;

      const edgeVis = visibleEdgeWhere(scope);
      const [outgoingRows, incomingRows, snapshotRows] = await Promise.all([
        executor
          .select({ edge: ontologyEdges, peer: ontologyObjects })
          .from(ontologyEdges)
          .innerJoin(ontologyObjects, eq(ontologyObjects.uri, ontologyEdges.toUri))
          .where(and(eq(ontologyEdges.fromUri, uri), edgeVis))
          .orderBy(
            ontologyEdges.lifecycleState,
            desc(ontologyEdges.updatedAt),
            ontologyEdges.relation,
            ontologyEdges.toUri,
          ),
        executor
          .select({ edge: ontologyEdges, peer: ontologyObjects })
          .from(ontologyEdges)
          .innerJoin(ontologyObjects, eq(ontologyObjects.uri, ontologyEdges.fromUri))
          .where(and(eq(ontologyEdges.toUri, uri), edgeVis))
          .orderBy(
            ontologyEdges.lifecycleState,
            desc(ontologyEdges.updatedAt),
            ontologyEdges.relation,
            ontologyEdges.fromUri,
          ),
        executor
          .select()
          .from(ontologyObjectSnapshots)
          .where(eq(ontologyObjectSnapshots.uri, uri))
          .orderBy(desc(ontologyObjectSnapshots.id))
          .limit(SNAPSHOT_HISTORY_LIMIT),
      ]);

      return {
        object: toOntologyObjectView(objectRow),
        outgoingEdges: outgoingRows.map((r) => toOntologyNeighborEdgeView(r.edge, r.peer)),
        incomingEdges: incomingRows.map((r) => toOntologyNeighborEdgeView(r.edge, r.peer)),
        snapshots: snapshotRows.map(toOntologySnapshotView),
      };
    },
  };
}
