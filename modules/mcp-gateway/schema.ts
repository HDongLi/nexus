import type { OntologyObjectType, OntologyToolMutability } from "@nexus/ontology";
import { projects } from "@nexus/projects";
import { desc, sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 统一 Skill & MCP 反向代理安全网关 7 张模块私有表（2026-12-11 T-0127，设计 §2）：
 * - 零内部 import（严守架构闸 schema-depends-on-nothing-internal）；
 * - 全部工程级表 project_id 统一对 projects.id 建 ON DELETE CASCADE 外键，绝不阻塞删除工程；
 * - mcp_gateway_project_servers 通过数据库级 CHECK (transport = 'http') 硬禁工程级 stdio。
 */

export const mcpGatewayGlobalSkills = pgTable(
  "mcp_gateway_global_skills",
  {
    id: uuid("id").primaryKey(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    contentMarkdown: text("content_markdown").notNull(),
    mutability: text("mutability").$type<OntologyToolMutability>().notNull().default("read_only"),
    targetObjectTypes: jsonb("target_object_types")
      .$type<OntologyObjectType[]>()
      .notNull()
      .default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("mcp_gw_global_skills_slug_lower_idx").on(sql`lower(${table.slug})`),
    check(
      "mcp_gw_global_skills_mutability_check",
      sql`${table.mutability} IN ('read_only', 'reversible_write', 'critical_write')`,
    ),
  ],
);

export const mcpGatewayGlobalServers = pgTable(
  "mcp_gateway_global_servers",
  {
    id: uuid("id").primaryKey(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    transport: text("transport").notNull(),
    url: text("url").notNull().default(""),
    authHeaderName: text("auth_header_name").notNull().default(""),
    secretCipher: text("secret_cipher").notNull().default(""),
    secretMask: text("secret_mask").notNull().default(""),
    command: text("command").notNull().default(""),
    argsJson: jsonb("args_json").$type<string[]>().notNull().default([]),
    envNamesJson: jsonb("env_names_json").$type<string[]>().notNull().default([]),
    mutability: text("mutability")
      .$type<OntologyToolMutability>()
      .notNull()
      .default("reversible_write"),
    targetObjectTypes: jsonb("target_object_types")
      .$type<OntologyObjectType[]>()
      .notNull()
      .default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("mcp_gw_global_servers_slug_lower_idx").on(sql`lower(${table.slug})`),
    check("mcp_gw_global_servers_transport_check", sql`${table.transport} IN ('http', 'stdio')`),
    check(
      "mcp_gw_global_servers_mutability_check",
      sql`${table.mutability} IN ('read_only', 'reversible_write', 'critical_write')`,
    ),
  ],
);

export const mcpGatewayProjectSkills = pgTable(
  "mcp_gateway_project_skills",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    contentMarkdown: text("content_markdown").notNull(),
    mutability: text("mutability").$type<OntologyToolMutability>().notNull().default("read_only"),
    targetObjectTypes: jsonb("target_object_types")
      .$type<OntologyObjectType[]>()
      .notNull()
      .default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("mcp_gw_project_skills_proj_slug_lower_idx").on(
      table.projectId,
      sql`lower(${table.slug})`,
    ),
    index("mcp_gw_project_skills_proj_idx").on(table.projectId),
    check(
      "mcp_gw_project_skills_mutability_check",
      sql`${table.mutability} IN ('read_only', 'reversible_write', 'critical_write')`,
    ),
  ],
);

export const mcpGatewayProjectServers = pgTable(
  "mcp_gateway_project_servers",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    transport: text("transport").notNull().default("http"),
    url: text("url").notNull(),
    authHeaderName: text("auth_header_name").notNull().default(""),
    secretCipher: text("secret_cipher").notNull().default(""),
    secretMask: text("secret_mask").notNull().default(""),
    mutability: text("mutability")
      .$type<OntologyToolMutability>()
      .notNull()
      .default("reversible_write"),
    targetObjectTypes: jsonb("target_object_types")
      .$type<OntologyObjectType[]>()
      .notNull()
      .default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("mcp_gw_project_servers_proj_slug_lower_idx").on(
      table.projectId,
      sql`lower(${table.slug})`,
    ),
    index("mcp_gw_project_servers_proj_idx").on(table.projectId),
    check("mcp_gw_project_servers_http_only_check", sql`${table.transport} = 'http'`),
    check(
      "mcp_gw_project_servers_mutability_check",
      sql`${table.mutability} IN ('read_only', 'reversible_write', 'critical_write')`,
    ),
  ],
);

export const mcpGatewaySkillBindings = pgTable(
  "mcp_gateway_skill_bindings",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    globalSkillId: uuid("global_skill_id")
      .notNull()
      .references(() => mcpGatewayGlobalSkills.id, { onDelete: "cascade" }),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "mcp_gw_skill_bindings_pkey",
      columns: [table.projectId, table.globalSkillId],
    }),
  ],
);

export const mcpGatewayServerBindings = pgTable(
  "mcp_gateway_server_bindings",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    globalServerId: uuid("global_server_id")
      .notNull()
      .references(() => mcpGatewayGlobalServers.id, { onDelete: "cascade" }),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "mcp_gw_server_bindings_pkey",
      columns: [table.projectId, table.globalServerId],
    }),
  ],
);

export const mcpGatewayTokens = pgTable(
  "mcp_gateway_tokens",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    rateLimitPerMinute: integer("rate_limit_per_minute").notNull().default(60),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    minuteWindow: text("minute_window").notNull().default(""),
    minuteCount: integer("minute_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("mcp_gw_tokens_proj_name_lower_idx").on(table.projectId, sql`lower(${table.name})`),
    index("mcp_gw_tokens_proj_created_idx").on(table.projectId, desc(table.createdAt)),
    check(
      "mcp_gw_tokens_rate_check",
      sql`${table.rateLimitPerMinute} >= 1 AND ${table.rateLimitPerMinute} <= 1000`,
    ),
    check("mcp_gw_tokens_minute_count_check", sql`${table.minuteCount} >= 0`),
  ],
);

export type GlobalSkillRow = typeof mcpGatewayGlobalSkills.$inferSelect;
export type NewGlobalSkillRow = typeof mcpGatewayGlobalSkills.$inferInsert;
export type GlobalServerRow = typeof mcpGatewayGlobalServers.$inferSelect;
export type NewGlobalServerRow = typeof mcpGatewayGlobalServers.$inferInsert;
export type ProjectSkillRow = typeof mcpGatewayProjectSkills.$inferSelect;
export type NewProjectSkillRow = typeof mcpGatewayProjectSkills.$inferInsert;
export type ProjectServerRow = typeof mcpGatewayProjectServers.$inferSelect;
export type NewProjectServerRow = typeof mcpGatewayProjectServers.$inferInsert;
export type SkillBindingRow = typeof mcpGatewaySkillBindings.$inferSelect;
export type NewSkillBindingRow = typeof mcpGatewaySkillBindings.$inferInsert;
export type ServerBindingRow = typeof mcpGatewayServerBindings.$inferSelect;
export type NewServerBindingRow = typeof mcpGatewayServerBindings.$inferInsert;
export type McpGatewayTokenRow = typeof mcpGatewayTokens.$inferSelect;
export type NewMcpGatewayTokenRow = typeof mcpGatewayTokens.$inferInsert;
