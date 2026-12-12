import type { OntologyLifecycleState, OntologyObjectType, OntologyRelation } from "@nexus/ontology";
import { desc, sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 企业纯粹客观语义本体（Is）四张私有持久化表（2026-12-12 T-0134，设计 §2.2.1）：
 * 1. ontology_cursors：EventLog 升序游标消费断点；
 * 2. ontology_objects：十类客观实体延续体（Continuant）规范 URI 与最新事实属性；
 * 3. ontology_object_snapshots：属性与生命周期变迁不可篡改留痕（(uri, event_id) 唯一防重放膨胀）；
 * 4. ontology_edges：六类对象对对象（O2O）有向客观语义关系图。
 *
 * 严守休谟法则与架构闸：零内部文件依赖、零跨模块 SQL 外键、零角色/策略/审批列。
 */
export const ontologyCursors = pgTable("ontology_cursors", {
  consumer: text("consumer").primaryKey().notNull(),
  lastEventId: bigint("last_event_id", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const ontologyObjects = pgTable(
  "ontology_objects",
  {
    uri: text("uri").primaryKey().notNull(),
    objectType: text("object_type").$type<OntologyObjectType>().notNull(),
    objectId: text("object_id").notNull(),
    projectId: uuid("project_id"),
    title: text("title").notNull(),
    subtitle: text("subtitle").notNull().default(""),
    lifecycleState: text("lifecycle_state")
      .$type<OntologyLifecycleState>()
      .notNull()
      .default("active"),
    attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull().default({}),
    firstEventId: bigint("first_event_id", { mode: "number" }).notNull(),
    lastEventId: bigint("last_event_id", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("ontology_objects_uri_check", sql`${table.uri} LIKE 'nx://%/%'`),
    check(
      "ontology_objects_type_check",
      sql`${table.objectType} IN ('project', 'host', 'release', 'feedback', 'sandbox', 'ai_route', 'mcp_server', 'skill', 'agent_role', 'external')`,
    ),
    check(
      "ontology_objects_lifecycle_check",
      sql`${table.lifecycleState} IN ('active', 'retired')`,
    ),
    uniqueIndex("ontology_objects_type_id_unique").on(table.objectType, table.objectId),
    index("ontology_objects_type_lifecycle_updated_idx").on(
      table.objectType,
      table.lifecycleState,
      desc(table.updatedAt),
    ),
    index("ontology_objects_project_updated_idx").on(table.projectId, desc(table.updatedAt)),
  ],
);

export const ontologyObjectSnapshots = pgTable(
  "ontology_object_snapshots",
  {
    id: bigserial("id", { mode: "number" }).primaryKey().notNull(),
    uri: text("uri")
      .notNull()
      .references(() => ontologyObjects.uri, { onDelete: "cascade" }),
    eventId: bigint("event_id", { mode: "number" }).notNull(),
    eventType: text("event_type").notNull(),
    lifecycleState: text("lifecycle_state").$type<OntologyLifecycleState>().notNull(),
    title: text("title").notNull(),
    attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull().default({}),
    summary: text("summary").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "ontology_object_snapshots_lifecycle_check",
      sql`${table.lifecycleState} IN ('active', 'retired')`,
    ),
    uniqueIndex("ontology_object_snapshots_uri_event_unique").on(table.uri, table.eventId),
    index("ontology_object_snapshots_uri_id_idx").on(table.uri, desc(table.id)),
  ],
);

export const ontologyEdges = pgTable(
  "ontology_edges",
  {
    fromUri: text("from_uri").notNull(),
    relation: text("relation").$type<OntologyRelation>().notNull(),
    toUri: text("to_uri").notNull(),
    lifecycleState: text("lifecycle_state")
      .$type<OntologyLifecycleState>()
      .notNull()
      .default("active"),
    projectId: uuid("project_id"),
    attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull().default({}),
    firstEventId: bigint("first_event_id", { mode: "number" }).notNull(),
    lastEventId: bigint("last_event_id", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "ontology_edges_pkey",
      columns: [table.fromUri, table.relation, table.toUri],
    }),
    check(
      "ontology_edges_relation_check",
      sql`${table.relation} IN ('deployed_on', 'bound_to', 'governed_by', 'exposes_tool', 'routes_via', 'collaborates_with')`,
    ),
    check("ontology_edges_lifecycle_check", sql`${table.lifecycleState} IN ('active', 'retired')`),
    index("ontology_edges_from_lifecycle_idx").on(table.fromUri, table.lifecycleState),
    index("ontology_edges_to_lifecycle_idx").on(table.toUri, table.lifecycleState),
    index("ontology_edges_relation_lifecycle_idx").on(table.relation, table.lifecycleState),
  ],
);

export type OntologyCursorRow = typeof ontologyCursors.$inferSelect;
export type NewOntologyCursorRow = typeof ontologyCursors.$inferInsert;
export type OntologyObjectRow = typeof ontologyObjects.$inferSelect;
export type NewOntologyObjectRow = typeof ontologyObjects.$inferInsert;
export type OntologyObjectSnapshotRow = typeof ontologyObjectSnapshots.$inferSelect;
export type NewOntologyObjectSnapshotRow = typeof ontologyObjectSnapshots.$inferInsert;
export type OntologyEdgeRow = typeof ontologyEdges.$inferSelect;
export type NewOntologyEdgeRow = typeof ontologyEdges.$inferInsert;
