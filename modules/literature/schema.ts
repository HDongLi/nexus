import { asc, desc, sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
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
 * 纯粹文献馆的六张持久化表（2026-12-10 T-0120，2026-12-11 T-0125 三层分类，2026-12-12 T-0136 相变双轨、多业务域与 10 类 nx:// 对象）：
 * 1. literature_cursors：EventLog 升序游标断点；
 * 2. literature_source_tokens：按源签发的 nx_lit_ 256 位随机 Bearer 令牌散列与两级限频窗口；
 * 3. literature_cases：确定性关联键聚合的文献案卷（含主/多业务职能域、首帧初始意图与当前意图双轨及校准锁）；
 * 4. literature_case_objects：OCEL 2.0 × 企业本体十类多对多类型化锚点对象与规范 nx:// URI（ON DELETE CASCADE）；
 * 5. literature_entries：只追加、不可篡改的四层因果时间线条目；
 * 6. literature_case_feedbacks：人工现实反馈（valid / false_positive）打标留痕。
 *
 * 零内部文件依赖（守住架构闸 schema-depends-on-nothing-internal），零跨模块硬外键。
 */
export const literatureCursors = pgTable("literature_cursors", {
  consumer: text("consumer").primaryKey().notNull(),
  lastEventId: bigint("last_event_id", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const literatureSourceTokens = pgTable(
  "literature_source_tokens",
  {
    id: uuid("id").primaryKey().notNull(),
    source: text("source").notNull(),
    name: text("name").notNull(),
    defaultProjectId: uuid("default_project_id"),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    rateLimitPerMinute: integer("rate_limit_per_minute"),
    dailyLimit: integer("daily_limit"),
    minuteWindow: text("minute_window").notNull().default(""),
    minuteCount: integer("minute_count").notNull().default(0),
    dailyWindow: text("daily_window").notNull().default(""),
    dailyCount: integer("daily_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("literature_tokens_source_name_lower_idx").on(
      table.source,
      sql`lower(${table.name})`,
    ),
    check(
      "literature_tokens_rate_minute_check",
      sql`${table.rateLimitPerMinute} is null or (${table.rateLimitPerMinute} >= 1 and ${table.rateLimitPerMinute} <= 1000)`,
    ),
    check(
      "literature_tokens_daily_limit_check",
      sql`${table.dailyLimit} is null or (${table.dailyLimit} >= 1 and ${table.dailyLimit} <= 50000)`,
    ),
    check("literature_tokens_minute_count_check", sql`${table.minuteCount} >= 0`),
    check("literature_tokens_daily_count_check", sql`${table.dailyCount} >= 0`),
  ],
);

export const literatureCases = pgTable(
  "literature_cases",
  {
    id: uuid("id").primaryKey().notNull(),
    caseKey: text("case_key").notNull().unique(),
    title: text("title").notNull(),
    projectId: uuid("project_id"),
    hostNode: text("host_node"),
    primarySource: text("primary_source").notNull(),
    latestKind: text("latest_kind").notNull(),
    severity: text("severity").notNull().default("info"),
    entryCount: integer("entry_count").notNull().default(0),
    feedbackItemId: uuid("feedback_item_id"),
    taskId: uuid("task_id"),
    sandboxId: uuid("sandbox_id"),
    sessionId: uuid("session_id"),
    approvalId: uuid("approval_id"),
    traceId: text("trace_id"),
    businessDomain: text("business_domain").notNull().default(""),
    businessDomains: jsonb("business_domains").$type<string[]>().default([]).notNull(),
    originIntent: text("origin_intent").notNull().default("evolution"),
    intentGenre: text("intent_genre").notNull().default("evolution"),
    taxonomyOverridden: boolean("taxonomy_overridden").notNull().default(false),
    feedbackVerdict: text("feedback_verdict"),
    feedbackNote: text("feedback_note"),
    feedbackById: uuid("feedback_by_id"),
    feedbackAt: timestamp("feedback_at", { withTimezone: true }),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "literature_cases_severity_check",
      sql`${table.severity} in ('info', 'warn', 'critical')`,
    ),
    check(
      "literature_cases_verdict_check",
      sql`${table.feedbackVerdict} is null or ${table.feedbackVerdict} in ('valid', 'false_positive')`,
    ),
    check(
      "literature_cases_business_domain_len_check",
      sql`char_length(${table.businessDomain}) <= 32`,
    ),
    check(
      "literature_cases_origin_intent_check",
      sql`${table.originIntent} in ('creation', 'evolution', 'remediation', 'incident', 'governance')`,
    ),
    check(
      "literature_cases_intent_genre_check",
      sql`${table.intentGenre} in ('creation', 'evolution', 'remediation', 'incident', 'governance')`,
    ),
    index("literature_cases_domains_gin_idx").using("gin", table.businessDomains),
    index("literature_cases_project_activity_idx").on(table.projectId, desc(table.lastActivityAt)),
    index("literature_cases_verdict_activity_idx").on(
      table.feedbackVerdict,
      desc(table.lastActivityAt),
    ),
    index("literature_cases_domain_activity_idx").on(
      table.businessDomain,
      desc(table.lastActivityAt),
    ),
    index("literature_cases_genre_activity_idx").on(table.intentGenre, desc(table.lastActivityAt)),
    index("literature_cases_task_idx")
      .on(table.taskId)
      .where(sql`${table.taskId} is not null`),
    index("literature_cases_sandbox_idx")
      .on(table.sandboxId)
      .where(sql`${table.sandboxId} is not null`),
    index("literature_cases_session_idx")
      .on(table.sessionId)
      .where(sql`${table.sessionId} is not null`),
    index("literature_cases_trace_idx")
      .on(table.traceId)
      .where(sql`${table.traceId} is not null`),
  ],
);

export const literatureCaseObjects = pgTable(
  "literature_case_objects",
  {
    caseId: uuid("case_id")
      .notNull()
      .references(() => literatureCases.id, { onDelete: "cascade" }),
    objectType: text("object_type").notNull(),
    objectId: text("object_id").notNull(),
    objectUri: text("object_uri").notNull().default(""),
    label: text("label").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "literature_case_objects_pk",
      columns: [table.caseId, table.objectType, table.objectId],
    }),
    check(
      "literature_case_objects_type_check",
      sql`${table.objectType} in ('project', 'host', 'release', 'feedback', 'sandbox', 'ai_route', 'mcp_server', 'skill', 'agent_role', 'external')`,
    ),
    index("literature_case_objects_type_id_idx").on(table.objectType, table.objectId),
    index("literature_case_objects_uri_idx").on(table.objectUri),
  ],
);

export const literatureEntries = pgTable(
  "literature_entries",
  {
    id: bigserial("id", { mode: "number" }).primaryKey().notNull(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => literatureCases.id, { onDelete: "restrict" }),
    eventId: bigint("event_id", { mode: "number" }).unique(),
    source: text("source").notNull(),
    externalId: text("external_id"),
    eventType: text("event_type").notNull(),
    causalLayer: text("causal_layer").notNull(),
    severity: text("severity").notNull().default("info"),
    projectId: uuid("project_id"),
    hostNode: text("host_node"),
    actorId: uuid("actor_id"),
    traceId: text("trace_id"),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    attributes: jsonb("attributes").$type<Record<string, unknown>>().notNull().default({}),
    redacted: boolean("redacted").notNull().default(false),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "literature_entries_layer_check",
      sql`${table.causalLayer} in ('L1_signal', 'L2_judgment', 'L3_decision', 'L4_outcome')`,
    ),
    uniqueIndex("literature_entries_source_external_unique")
      .on(table.source, table.externalId)
      .where(sql`${table.externalId} is not null`),
    index("literature_entries_case_seq_idx").on(table.caseId, asc(table.id)),
    index("literature_entries_search_time_idx").on(
      desc(table.occurredAt),
      table.source,
      table.eventType,
    ),
  ],
);

export const literatureCaseFeedbacks = pgTable(
  "literature_case_feedbacks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey().notNull(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => literatureCases.id, { onDelete: "cascade" }),
    verdict: text("verdict").notNull(),
    note: text("note").notNull().default(""),
    actorId: uuid("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "literature_case_feedbacks_verdict_check",
      sql`${table.verdict} in ('valid', 'false_positive')`,
    ),
    index("literature_case_feedbacks_case_idx").on(table.caseId, desc(table.id)),
  ],
);

export type LiteratureCursorRow = typeof literatureCursors.$inferSelect;
export type NewLiteratureCursorRow = typeof literatureCursors.$inferInsert;
export type LiteratureSourceTokenRow = typeof literatureSourceTokens.$inferSelect;
export type NewLiteratureSourceTokenRow = typeof literatureSourceTokens.$inferInsert;
export type LiteratureCaseRow = typeof literatureCases.$inferSelect;
export type NewLiteratureCaseRow = typeof literatureCases.$inferInsert;
export type LiteratureCaseObjectRow = typeof literatureCaseObjects.$inferSelect;
export type NewLiteratureCaseObjectRow = typeof literatureCaseObjects.$inferInsert;
export type LiteratureEntryRow = typeof literatureEntries.$inferSelect;
export type NewLiteratureEntryRow = typeof literatureEntries.$inferInsert;
export type LiteratureCaseFeedbackRow = typeof literatureCaseFeedbacks.$inferSelect;
export type NewLiteratureCaseFeedbackRow = typeof literatureCaseFeedbacks.$inferInsert;
