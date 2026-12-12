import { sql } from "drizzle-orm";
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
 * 控制芯核六张持久化表（2026-12-10 T-0121，设计 3B §3）：
 * 零跨模块共享表、零阻塞工程或人员删除的外键约束；
 * 数据库级 CHECK 强制锁死修改 ai-gateway 模型路由表永远 require_approval = true，
 * 部分唯一索引保证同节点同能力路由在途确认单唯一互斥。
 */

export const cyberneticsCursors = pgTable("cybernetics_cursors", {
  consumer: text("consumer").primaryKey().notNull(),
  lastEventId: bigint("last_event_id", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const cyberneticsRules = pgTable(
  "cybernetics_rules",
  {
    id: text("id").primaryKey().notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    triggerKind: text("trigger_kind").notNull(),
    actionKind: text("action_kind").notNull(),
    requireApproval: boolean("require_approval").notNull().default(false),
    cooldownSeconds: integer("cooldown_seconds").notNull().default(1800),
    maxHops: integer("max_hops").notNull().default(3),
    config: jsonb("config")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    version: integer("version").notNull().default(1),
    updatedById: uuid("updated_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "cybernetics_rules_action_check",
      sql`${table.actionKind} in ('alert_only', 'enqueue_project_diagnosis', 'upsert_ai_gateway_route', 'allow_critical_mcp_tool')`,
    ),
    check(
      "cybernetics_rules_gateway_approval_mandatory",
      sql`${table.actionKind} <> 'upsert_ai_gateway_route' or ${table.requireApproval} = true`,
    ),
    check(
      "cybernetics_rules_cooldown_check",
      sql`${table.cooldownSeconds} >= 0 and ${table.cooldownSeconds} <= 86400`,
    ),
    check("cybernetics_rules_max_hops_check", sql`${table.maxHops} >= 1 and ${table.maxHops} <= 3`),
    check("cybernetics_rules_version_check", sql`${table.version} >= 1`),
  ],
);

export const cyberneticsRuleVersions = pgTable(
  "cybernetics_rule_versions",
  {
    ruleId: text("rule_id")
      .notNull()
      .references(() => cyberneticsRules.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    actorId: uuid("actor_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "cybernetics_rule_versions_pk",
      columns: [table.ruleId, table.version],
    }),
  ],
);

export const cyberneticsCooldowns = pgTable(
  "cybernetics_cooldowns",
  {
    fingerprint: text("fingerprint").primaryKey().notNull(),
    ruleId: text("rule_id").notNull(),
    lastTriggeredAt: timestamp("last_triggered_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("cybernetics_cooldowns_expires_idx").on(table.expiresAt)],
);

export const cyberneticsApprovals = pgTable(
  "cybernetics_approvals",
  {
    id: uuid("id").primaryKey().notNull(),
    caseKey: text("case_key").notNull(),
    ruleId: text("rule_id").notNull(),
    ruleVersion: integer("rule_version").notNull(),
    actionKind: text("action_kind").notNull(),
    targetNode: text("target_node").notNull(),
    capability: text("capability"),
    projectId: uuid("project_id"),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("pending"),
    actorId: uuid("actor_id"),
    decisionNote: text("decision_note"),
    failCount: integer("fail_count").notNull().default(0),
    lastError: text("last_error"),
    appliedResult: jsonb("applied_result").$type<Record<string, unknown> | null>(),
    executingAt: timestamp("executing_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "cybernetics_approvals_status_check",
      sql`${table.status} in ('pending', 'executing', 'approved', 'rejected')`,
    ),
    check(
      "cybernetics_approvals_action_check",
      sql`${table.actionKind} in ('alert_only', 'enqueue_project_diagnosis', 'upsert_ai_gateway_route', 'allow_critical_mcp_tool')`,
    ),
    uniqueIndex("cybernetics_approvals_gateway_inflight_unique")
      .on(table.targetNode, table.capability)
      .where(
        sql`${table.status} in ('pending', 'executing') and ${table.actionKind} = 'upsert_ai_gateway_route' and ${table.capability} is not null`,
      ),
    uniqueIndex("cybernetics_approvals_mcp_tool_inflight_unique")
      .on(table.projectId, table.capability)
      .where(
        sql`${table.status} in ('pending', 'executing') and ${table.actionKind} = 'allow_critical_mcp_tool' and ${table.projectId} is not null and ${table.capability} is not null`,
      ),
    index("cybernetics_approvals_status_created_idx").on(table.status, table.createdAt.desc()),
  ],
);

export const cyberneticsEvaluations = pgTable(
  "cybernetics_evaluations",
  {
    id: bigserial("id", { mode: "number" }).primaryKey().notNull(),
    eventId: bigint("event_id", { mode: "number" }),
    caseKey: text("case_key").notNull(),
    projectId: uuid("project_id"),
    hostNode: text("host_node"),
    ruleId: text("rule_id").notNull(),
    ruleVersion: integer("rule_version").notNull(),
    causalHop: integer("causal_hop").notNull().default(1),
    fingerprint: text("fingerprint").notNull(),
    verdict: text("verdict").notNull(),
    detail: text("detail").notNull(),
    taskId: uuid("task_id"),
    approvalId: uuid("approval_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "cybernetics_evaluations_verdict_check",
      sql`${table.verdict} in ('auto_executed', 'approval_created', 'alert_only', 'breaker_cooldown', 'breaker_hop_limit', 'breaker_in_flight', 'skipped_disabled', 'guardrail_allowed', 'guardrail_denied')`,
    ),
    index("cybernetics_evaluations_created_idx").on(table.createdAt.desc(), table.id.desc()),
    index("cybernetics_evaluations_project_verdict_idx")
      .on(table.projectId, table.verdict, table.createdAt.desc())
      .where(sql`${table.projectId} is not null and ${table.taskId} is not null`),
  ],
);

export type CyberneticsCursorRow = typeof cyberneticsCursors.$inferSelect;
export type CyberneticsRuleRow = typeof cyberneticsRules.$inferSelect;
export type NewCyberneticsRuleRow = typeof cyberneticsRules.$inferInsert;
export type CyberneticsRuleVersionRow = typeof cyberneticsRuleVersions.$inferSelect;
export type NewCyberneticsRuleVersionRow = typeof cyberneticsRuleVersions.$inferInsert;
export type CyberneticsCooldownRow = typeof cyberneticsCooldowns.$inferSelect;
export type CyberneticsApprovalRow = typeof cyberneticsApprovals.$inferSelect;
export type NewCyberneticsApprovalRow = typeof cyberneticsApprovals.$inferInsert;
export type CyberneticsEvaluationRow = typeof cyberneticsEvaluations.$inferSelect;
export type NewCyberneticsEvaluationRow = typeof cyberneticsEvaluations.$inferInsert;
