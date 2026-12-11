import { sql } from "drizzle-orm";
import {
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
 * 跨面协同桥的三张持久化表（2026-12-10 T-0117，设计 2B §2）：
 * 1. face_bridge_outbox：Prod 与 Dev 共用退避发件箱，绝不阻塞用户请求主路径；
 * 2. face_bridge_tickets：一次性跨面单点换票表，仅存 64 位十六进制 SHA-256 摘要，消费即焚；
 * 3. face_bridge_nonces：机间 HMAC 300 秒回放窗口随机数账本。
 *
 * 严守模块单向边界：本模块不直接 import modules/identity；仅通过非导出同名影子表向 Drizzle 声明级联外键。
 */
const identityUsersFkTarget = pgTable("identity_users", {
  id: uuid("id").primaryKey(),
});

export const faceBridgeOutbox = pgTable(
  "face_bridge_outbox",
  {
    id: bigserial("id", { mode: "number" }).primaryKey().notNull(),
    targetNode: text("target_node").notNull(),
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "face_bridge_outbox_kind_check",
      sql`${table.kind} in ('roster_sync', 'feedback_submit', 'feedback_reply', 'feedback_update', 'ai_gateway_telemetry')`,
    ),
    check(
      "face_bridge_outbox_status_check",
      sql`${table.status} in ('pending', 'delivered', 'failed')`,
    ),
    uniqueIndex("face_bridge_outbox_pending_dedupe_idx")
      .on(table.targetNode, table.dedupeKey)
      .where(sql`${table.status} = 'pending'`),
    index("face_bridge_outbox_due_idx").on(table.status, table.nextAttemptAt, table.id),
  ],
);

export const faceBridgeTickets = pgTable(
  "face_bridge_tickets",
  {
    /** 仅存 32 字节原始票据的 64 位小写十六进制 SHA-256 摘要，数据库零明文票据。 */
    ticketHash: text("ticket_hash").primaryKey().notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => identityUsersFkTarget.id, { onDelete: "cascade" }),
    username: text("username").notNull(),
    sourceNode: text("source_node").notNull(),
    nextPath: text("next_path").notNull().default("/dev"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("face_bridge_tickets_expires_at_idx").on(table.expiresAt)],
);

export const faceBridgeNonces = pgTable(
  "face_bridge_nonces",
  {
    nodeId: text("node_id").notNull(),
    nonce: text("nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "face_bridge_nonces_node_id_nonce_pk",
      columns: [table.nodeId, table.nonce],
    }),
    index("face_bridge_nonces_expires_at_idx").on(table.expiresAt),
  ],
);

export const faceBridgeGatewaySnapshots = pgTable("face_bridge_gateway_snapshots", {
  nodeId: text("node_id").primaryKey().notNull(),
  overallHealth: text("overall_health").notNull(),
  okProviders: integer("ok_providers").notNull().default(0),
  totalProviders: integer("total_providers").notNull().default(0),
  defaultCapability: text("default_capability").notNull().default("text"),
  strictModels: boolean("strict_models").notNull().default(false),
  providers: jsonb("providers")
    .$type<unknown[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  routes: jsonb("routes")
    .$type<unknown[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  syncedAt: timestamp("synced_at", { withTimezone: true }).notNull(),
});

export type OutboxRow = typeof faceBridgeOutbox.$inferSelect;
export type NewOutboxRow = typeof faceBridgeOutbox.$inferInsert;
export type TicketRow = typeof faceBridgeTickets.$inferSelect;
export type NewTicketRow = typeof faceBridgeTickets.$inferInsert;
export type NonceRow = typeof faceBridgeNonces.$inferSelect;
export type NewNonceRow = typeof faceBridgeNonces.$inferInsert;
export type GatewaySnapshotRow = typeof faceBridgeGatewaySnapshots.$inferSelect;
export type NewGatewaySnapshotRow = typeof faceBridgeGatewaySnapshots.$inferInsert;
