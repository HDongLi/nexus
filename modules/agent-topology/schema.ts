import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 组织拓扑模块自有表定义（2026-12-11 T-0129，设计 §2.2）。
 * 严禁对 projects(id) 或其他模块表建立跨模块 SQL 外键，确保工程删除永不被拓扑表以 23001/23503 阻塞。
 * 只声明表，零内部 import（架构闸 schema-depends-on-nothing-internal）。
 */

export const agentTopologyNodes = pgTable(
  "agent_topology_nodes",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    functionalRole: text("functional_role").notNull(),
    domainCategory: text("domain_category").default("").notNull(),
    charterPrompt: text("charter_prompt").default("").notNull(),
    inheritedSkills: jsonb("inherited_skills").$type<string[]>().default([]).notNull(),
    hostProjectId: uuid("host_project_id"),
    responseSlaSeconds: integer("response_sla_seconds"),
    enabled: boolean("enabled").default(true).notNull(),
    sortOrder: integer("sort_order").default(0).notNull(),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("agent_topology_nodes_lower_name_idx").on(sql`lower(${table.name})`),
    check("agent_topology_nodes_id_prefix_check", sql`${table.id} LIKE 'func:%'`),
    check(
      "agent_topology_nodes_role_check",
      sql`${table.functionalRole} IN ('executive', 'domain_lead', 'triage', 'security_reviewer', 'ops_inspector')`,
    ),
    check(
      "agent_topology_nodes_response_sla_check",
      sql`${table.responseSlaSeconds} IS NULL OR (${table.responseSlaSeconds} >= 60 AND ${table.responseSlaSeconds} <= 86400)`,
    ),
  ],
);

export const agentTopologyEdges = pgTable(
  "agent_topology_edges",
  {
    id: uuid("id").primaryKey(),
    fromNodeId: text("from_node_id").notNull(),
    toNodeId: text("to_node_id").notNull(),
    edgeKind: text("edge_kind").notNull(),
    label: text("label").default("").notNull(),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("agent_topology_edges_pair_kind_idx").on(
      table.fromNodeId,
      table.toNodeId,
      table.edgeKind,
    ),
    index("agent_topology_edges_from_idx").on(table.fromNodeId),
    index("agent_topology_edges_to_idx").on(table.toNodeId),
    check("agent_topology_edges_no_self_loop_check", sql`${table.fromNodeId} <> ${table.toNodeId}`),
    check(
      "agent_topology_edges_kind_check",
      sql`${table.edgeKind} IN ('supervises', 'collaborates')`,
    ),
  ],
);

export type AgentTopologyNodeRow = typeof agentTopologyNodes.$inferSelect;
export type NewAgentTopologyNodeRow = typeof agentTopologyNodes.$inferInsert;
export type AgentTopologyEdgeRow = typeof agentTopologyEdges.$inferSelect;
export type NewAgentTopologyEdgeRow = typeof agentTopologyEdges.$inferInsert;
