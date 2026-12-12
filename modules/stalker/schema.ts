import type { StalkerMatrixState } from "@nexus/stalker";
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
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 在途任务球权计分牌与死线吹哨人的三张表（2026-12-10 T-0120，设计 3A §2）：
 * 1. stalker_cursors：EventLog 升序游标断点；
 * 2. stalker_items：五元组 S_t=(x_t, b_t, d_t, k_t, h_t) 及永久违约锁 breached_at；
 * 3. stalker_steps：每次言语行为步进审计与 6×6 吸收马尔可夫统计样本。
 *
 * 2026-12-12 T-0135（迁移 0040）：stalker_items 加正交执行阶段 execution_stage、立约锁 has_pledged、
 * 违约性质 breach_kind 与父子查询索引；球权 CHECK 收敛为组织责任主体，stalker_steps 首次加同款 CHECK。
 *
 * 零内部文件依赖（守住架构闸 schema-depends-on-nothing-internal），零跨模块硬外键（不阻塞工程或账号删除）。
 */
export const stalkerCursors = pgTable("stalker_cursors", {
  consumer: text("consumer").primaryKey().notNull(),
  lastEventId: bigint("last_event_id", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const stalkerItems = pgTable(
  "stalker_items",
  {
    id: uuid("id").primaryKey().notNull(),
    correlationKey: text("correlation_key").notNull().unique(),
    parentItemId: uuid("parent_item_id"),
    sourceKind: text("source_kind").notNull(),
    title: text("title").notNull(),
    projectId: uuid("project_id"),
    feedbackItemId: uuid("feedback_item_id"),
    taskId: uuid("task_id"),
    sandboxId: uuid("sandbox_id"),
    sessionId: uuid("session_id"),
    sandboxTaskTag: text("sandbox_task_tag"),
    submitterId: uuid("submitter_id"),
    hostNode: text("host_node"),
    matrixState: text("matrix_state").notNull(),
    status: text("status").notNull(),
    resolution: text("resolution"),
    ballKind: text("ball_kind").notNull(),
    ballTargetId: text("ball_target_id"),
    ballLabel: text("ball_label").notNull(),
    expectedNext: jsonb("expected_next").$type<StalkerMatrixState[]>().notNull(),
    queryStreak: integer("query_streak").notNull().default(0),
    hopCount: integer("hop_count").notNull().default(0),
    maxHops: integer("max_hops").notNull().default(3),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    breachedAt: timestamp("breached_at", { withTimezone: true }),
    isTerminal: boolean("is_terminal").notNull().default(false),
    executionStage: text("execution_stage").notNull().default("idle"),
    hasPledged: boolean("has_pledged").notNull().default(false),
    breachKind: text("breach_kind"),
    lastEventId: bigint("last_event_id", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "stalker_items_matrix_state_check",
      sql`${table.matrixState} in ('opinion', 'query', 'request', 'directive', 'pledge', 'report', 'declare', 'expired')`,
    ),
    check(
      "stalker_items_status_check",
      sql`${table.status} in ('open', 'working', 'blocked', 'completed', 'rejected', 'expired')`,
    ),
    check(
      "stalker_items_ball_kind_check",
      sql`${table.ballKind} in ('system_admin', 'project_admin', 'agent_role', 'submitter', 'none')`,
    ),
    check(
      "stalker_items_execution_stage_check",
      sql`${table.executionStage} in ('idle', 'queued', 'in_sandbox', 'awaiting_child')`,
    ),
    check(
      "stalker_items_breach_kind_check",
      sql`${table.breachKind} is null or ${table.breachKind} in ('unaccepted_timeout', 'pledge_breach')`,
    ),
    check(
      "stalker_items_query_streak_check",
      sql`${table.queryStreak} >= 0 and ${table.queryStreak} <= 2`,
    ),
    check(
      "stalker_items_hop_count_check",
      sql`${table.hopCount} >= 0 and ${table.hopCount} <= ${table.maxHops}`,
    ),
    index("stalker_items_active_ball_idx").on(
      table.isTerminal,
      table.ballKind,
      table.projectId,
      table.updatedAt,
    ),
    index("stalker_items_overdue_scan_idx")
      .on(table.isTerminal, table.matrixState, table.deadlineAt)
      .where(sql`${table.isTerminal} = false and ${table.deadlineAt} is not null`),
    index("stalker_items_task_id_idx")
      .on(table.taskId)
      .where(sql`${table.taskId} is not null`),
    index("stalker_items_sandbox_id_idx")
      .on(table.sandboxId)
      .where(sql`${table.sandboxId} is not null`),
    index("stalker_items_session_id_idx")
      .on(table.sessionId)
      .where(sql`${table.sessionId} is not null`),
    index("stalker_items_parent_idx")
      .on(table.parentItemId, table.isTerminal)
      .where(sql`${table.parentItemId} is not null`),
    index("stalker_items_sandbox_tag_idx")
      .on(table.projectId, table.sandboxTaskTag)
      .where(sql`${table.sandboxTaskTag} is not null and ${table.isTerminal} = false`),
  ],
);

export const stalkerSteps = pgTable(
  "stalker_steps",
  {
    id: bigserial("id", { mode: "number" }).primaryKey().notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => stalkerItems.id, { onDelete: "cascade" }),
    projectId: uuid("project_id"),
    eventId: bigint("event_id", { mode: "number" }),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    direction: text("direction").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
    ballKind: text("ball_kind").notNull(),
    ballLabel: text("ball_label").notNull(),
    queryStreak: integer("query_streak").notNull(),
    hopCount: integer("hop_count").notNull(),
    summary: text("summary").notNull(),
    actorId: uuid("actor_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "stalker_steps_direction_check",
      sql`${table.direction} in ('up', 'peer', 'down', 'clock')`,
    ),
    check(
      "stalker_steps_ball_kind_check",
      sql`${table.ballKind} in ('system_admin', 'project_admin', 'agent_role', 'submitter', 'none')`,
    ),
    index("stalker_steps_item_seq_idx").on(table.itemId, table.id),
    index("stalker_steps_markov_idx")
      .on(table.projectId, table.fromState, table.toState)
      .where(sql`${table.fromState} is not null`),
  ],
);

export type StalkerCursorRow = typeof stalkerCursors.$inferSelect;
export type NewStalkerCursorRow = typeof stalkerCursors.$inferInsert;
export type StalkerItemRow = typeof stalkerItems.$inferSelect;
export type NewStalkerItemRow = typeof stalkerItems.$inferInsert;
export type StalkerStepRow = typeof stalkerSteps.$inferSelect;
export type NewStalkerStepRow = typeof stalkerSteps.$inferInsert;
