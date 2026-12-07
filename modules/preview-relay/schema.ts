import { projects } from "@nexus/projects";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 服务端开发预览实例表（PR-05..PR-16，设计 D2，2026-12-07）。
 * 零内部 import；project_id 外键指向 projects(id) ON DELETE CASCADE，不阻塞工程删除。
 * sandbox_id / started_by_id 不建外键，不阻塞沙盒废弃或账号删除。
 */
export const previewInstances = pgTable(
  "preview_instances",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("stopped"),
    phase: text("phase").notNull().default("idle"),
    targetKind: text("target_kind").notNull().default("branch"),
    sandboxId: uuid("sandbox_id"),
    targetRef: text("target_ref").notNull().default("main"),
    runningCommit: text("running_commit").notNull().default(""),
    latestCommit: text("latest_commit").notNull().default(""),
    /** 平台内部回环端口，仅驻库做唯一锁与排障，永不进入任何 API 响应。 */
    port: integer("port"),
    startedById: uuid("started_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
    failureReason: text("failure_reason").notNull().default(""),
    stopReason: text("stop_reason").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("preview_instances_port_unique")
      .on(table.port)
      .where(sql`${table.port} is not null`),
    index("preview_instances_status_active_idx").on(table.status, table.lastActiveAt),
    check(
      "preview_instances_status_check",
      sql`${table.status} in ('stopped', 'starting', 'running', 'stopping', 'failed')`,
    ),
    check(
      "preview_instances_phase_check",
      sql`${table.phase} in ('idle', 'extracting', 'building', 'booting', 'healthy', 'stopping')`,
    ),
    check("preview_instances_target_kind_check", sql`${table.targetKind} in ('branch', 'sandbox')`),
    check(
      "preview_instances_port_range_check",
      sql`${table.port} is null or (${table.port} >= 1024 and ${table.port} <= 65535)`,
    ),
  ],
);
