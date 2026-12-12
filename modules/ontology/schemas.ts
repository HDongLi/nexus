import {
  ONTOLOGY_OBJECT_TYPES,
  ONTOLOGY_RELATIONS,
  type OntologyObjectType,
  type OntologyRelation,
} from "@nexus/ontology";
import type { z } from "zod";
import {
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
} from "./routes.ts";
import type { OntologyEdgeRow, OntologyObjectRow, OntologyObjectSnapshotRow } from "./schema.ts";

/**
 * 客观语义本体 DTO 类型导出、空摘要构造与数据库行到契约视图的纯函数映射（2026-12-12 T-0134，设计 §2.2.3）。
 */

export {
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
};

export type OntologyObjectView = z.output<typeof ontologyObjectViewSchema>;
export type OntologyNeighborSummary = z.output<typeof ontologyNeighborSummarySchema>;
export type OntologyNeighborEdgeView = z.output<typeof ontologyNeighborEdgeViewSchema>;
export type OntologySnapshotView = z.output<typeof ontologySnapshotViewSchema>;
export type OntologyLifecycleCounts = z.output<typeof ontologyLifecycleCountsSchema>;
export type OntologySummaryView = z.output<typeof getOntologySummaryResponse>;
export type ListOntologyObjectsQuery = z.output<typeof listOntologyObjectsQuery>;
export type GetOntologyObjectParams = z.output<typeof getOntologyObjectParams>;
export type OntologyObjectDetailView = z.output<typeof getOntologyObjectResponse>;

/** 规范化 JSON 序列化（键按字典序排列、忽略 undefined），用于幂等快照变更比对防膨胀。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

export function createEmptyByObjectType(): Record<OntologyObjectType, OntologyLifecycleCounts> {
  const out = {} as Record<OntologyObjectType, OntologyLifecycleCounts>;
  for (const t of ONTOLOGY_OBJECT_TYPES) {
    out[t] = { active: 0, retired: 0 };
  }
  return out;
}

export function createEmptyByRelation(): Record<OntologyRelation, number> {
  const out = {} as Record<OntologyRelation, number>;
  for (const rel of ONTOLOGY_RELATIONS) {
    out[rel] = 0;
  }
  return out;
}

export function createEmptyOntologySummary(lastProjectedEventId: number): OntologySummaryView {
  return {
    totalObjects: 0,
    activeObjects: 0,
    retiredObjects: 0,
    totalActiveEdges: 0,
    byObjectType: createEmptyByObjectType(),
    byRelation: createEmptyByRelation(),
    lastProjectedEventId,
  };
}

export function toOntologyObjectView(row: OntologyObjectRow): OntologyObjectView {
  return {
    uri: row.uri,
    objectType: row.objectType,
    objectId: row.objectId,
    projectId: row.projectId,
    title: row.title,
    subtitle: row.subtitle,
    lifecycleState: row.lifecycleState,
    attributes: row.attributes,
    firstEventId: row.firstEventId,
    lastEventId: row.lastEventId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toOntologyNeighborEdgeView(
  edge: OntologyEdgeRow,
  neighbor: Pick<
    OntologyObjectRow,
    "uri" | "objectType" | "objectId" | "title" | "subtitle" | "lifecycleState"
  >,
): OntologyNeighborEdgeView {
  return {
    fromUri: edge.fromUri,
    relation: edge.relation,
    toUri: edge.toUri,
    lifecycleState: edge.lifecycleState,
    projectId: edge.projectId,
    attributes: edge.attributes,
    firstEventId: edge.firstEventId,
    lastEventId: edge.lastEventId,
    createdAt: edge.createdAt.toISOString(),
    updatedAt: edge.updatedAt.toISOString(),
    neighbor: {
      uri: neighbor.uri,
      objectType: neighbor.objectType,
      objectId: neighbor.objectId,
      title: neighbor.title,
      subtitle: neighbor.subtitle,
      lifecycleState: neighbor.lifecycleState,
    },
  };
}

export function toOntologySnapshotView(row: OntologyObjectSnapshotRow): OntologySnapshotView {
  return {
    id: row.id,
    uri: row.uri,
    eventId: row.eventId,
    eventType: row.eventType,
    lifecycleState: row.lifecycleState,
    title: row.title,
    attributes: row.attributes,
    summary: row.summary,
    occurredAt: row.occurredAt.toISOString(),
  };
}
