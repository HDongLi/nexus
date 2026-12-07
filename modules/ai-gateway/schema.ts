import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * AI 网关五张表定义（设计 P5「五张表结构」，2026-12-06）。
 * 只声明表，零内部 import（架构闸 schema-depends-on-nothing-internal）。
 */

export interface RouteParamsJson {
  temperature?: number | undefined;
  top_p?: number | undefined;
  max_tokens?: number | undefined;
}

/** 1. 上游供应商（GW-09、GW-10、GW-11）：统一单表，凭据只存环境变量名，不存明文密钥。 */
export const aiGatewayProviders = pgTable(
  "ai_gateway_providers",
  {
    id: uuid("id").primaryKey(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    baseUrl: text("base_url").notNull(),
    apiKeyEnvVar: text("api_key_env_var").notNull(),
    supportsStreamUsage: boolean("supports_stream_usage").notNull(),
    models: jsonb("models").$type<string[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [uniqueIndex("ai_gateway_providers_slug_lower_idx").on(sql`lower(${table.slug})`)],
);

/** 2. 网关总配置（GW-07、GW-08）：全平台恰一行（id = 1），缺省值只在代码里一份。 */
export const aiGatewayConfig = pgTable(
  "ai_gateway_config",
  {
    id: smallint("id").primaryKey(),
    enabled: boolean("enabled").notNull(),
    defaultProviderId: uuid("default_provider_id").references(() => aiGatewayProviders.id, {
      onDelete: "restrict",
    }),
    defaultCapability: text("default_capability").notNull(),
    strictModels: boolean("strict_models").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [check("ai_gateway_config_id_check", sql`${table.id} = 1`)],
);

/** 3. 能力路由表（GW-18、GW-19、GW-20）：能力名为主键，外键指向供应商（RESTRICT 兜底）。 */
export const aiGatewayRoutes = pgTable(
  "ai_gateway_routes",
  {
    capability: text("capability").primaryKey(),
    providerId: uuid("provider_id").references(() => aiGatewayProviders.id, {
      onDelete: "restrict",
    }),
    model: text("model").notNull(),
    params: jsonb("params").$type<RouteParamsJson>().notNull(),
    note: text("note").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("ai_gateway_routes_provider_id_idx").on(table.providerId)],
);

/** 4. 应用客户端、令牌散列与日配额（GW-25..GW-31）：只存 SHA-256 散列与前 12 位展示前缀。 */
export const aiGatewayApps = pgTable(
  "ai_gateway_apps",
  {
    id: uuid("id").primaryKey(),
    appSlug: text("app_slug").notNull(),
    displayName: text("display_name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    quotaDaily: bigint("quota_daily", { mode: "number" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("ai_gateway_apps_slug_lower_idx").on(sql`lower(${table.appSlug})`),
    check(
      "ai_gateway_apps_quota_daily_check",
      sql`${table.quotaDaily} is null or ${table.quotaDaily} > 0`,
    ),
  ],
);

/** 5. 可靠用量账本（GW-46、GW-49、GW-50）：与 EventLog 同事务写入，支持索引日配额与分页聚合。 */
export const aiGatewayUsageRecords = pgTable(
  "ai_gateway_usage_records",
  {
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity().primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    usageDay: text("usage_day").notNull(),
    appSlug: text("app_slug").notNull(),
    path: text("path").notNull(),
    capability: text("capability").notNull(),
    model: text("model").notNull(),
    providerSlug: text("provider_slug").notNull(),
    stream: boolean("stream").notNull(),
    status: integer("status").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    promptTokens: integer("prompt_tokens").notNull(),
    completionTokens: integer("completion_tokens").notNull(),
    totalTokens: integer("total_tokens").notNull(),
    usageSource: text("usage_source").notNull(),
    note: text("note").notNull(),
    requestId: text("request_id").notNull(),
  },
  (table) => [
    index("ai_gateway_usage_occurred_at_idx").on(table.occurredAt),
    index("ai_gateway_usage_app_day_idx").on(table.appSlug, table.usageDay),
    index("ai_gateway_usage_day_app_idx").on(table.usageDay, table.appSlug),
    check("ai_gateway_usage_latency_check", sql`${table.latencyMs} >= 0`),
    check("ai_gateway_usage_prompt_tokens_check", sql`${table.promptTokens} >= 0`),
    check("ai_gateway_usage_completion_tokens_check", sql`${table.completionTokens} >= 0`),
    check("ai_gateway_usage_total_tokens_check", sql`${table.totalTokens} >= 0`),
    check(
      "ai_gateway_usage_source_check",
      sql`${table.usageSource} in ('upstream_body', 'upstream_stream', 'unavailable')`,
    ),
  ],
);

export type ProviderRow = typeof aiGatewayProviders.$inferSelect;
export type NewProviderRow = typeof aiGatewayProviders.$inferInsert;
export type ConfigRow = typeof aiGatewayConfig.$inferSelect;
export type NewConfigRow = typeof aiGatewayConfig.$inferInsert;
export type RouteRow = typeof aiGatewayRoutes.$inferSelect;
export type NewRouteRow = typeof aiGatewayRoutes.$inferInsert;
export type AppRow = typeof aiGatewayApps.$inferSelect;
export type NewAppRow = typeof aiGatewayApps.$inferInsert;
export type UsageRecordRow = typeof aiGatewayUsageRecords.$inferSelect;
export type NewUsageRecordRow = typeof aiGatewayUsageRecords.$inferInsert;
