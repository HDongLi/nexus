import { desc, sql } from "drizzle-orm";
import {
  bigint,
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
 * 备份模块三张表（设计 P3「表与迁移计划」；规格 BK-05、BK-08、BK-09、BK-12、BK-14、BK-15）。
 * 不对 projects、servers、deploy_bindings 建外键，保证删除工程或绑定不被历史审计表阻塞（BK-15）。
 */

export const backupRuns = pgTable(
  "backup_runs",
  {
    id: uuid("id").primaryKey(),
    /** manual | scheduled */
    trigger: text("trigger").notNull(),
    /** all | projects | registry */
    scope: text("scope").notNull(),
    /** running | succeeded | partial | failed | interrupted */
    status: text("status").notNull(),
    /** 手动触发的管理员编号；定时触发为 null。 */
    createdById: uuid("created_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    succeededCount: integer("succeeded_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    skippedCount: integer("skipped_count").notNull().default(0),
    /** bigint 存总字节数，防大目录归档超出 32 位整数上限。 */
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    summary: text("summary").notNull().default(""),
  },
  (table) => [
    check("backup_runs_trigger_check", sql`${table.trigger} in ('manual', 'scheduled')`),
    check("backup_runs_scope_check", sql`${table.scope} in ('all', 'projects', 'registry')`),
    check(
      "backup_runs_status_check",
      sql`${table.status} in ('running', 'succeeded', 'partial', 'failed', 'interrupted')`,
    ),
    // 全平台单飞互斥：至多一条处于 running 态（规格 BK-05）。
    uniqueIndex("backup_runs_one_running")
      .on(sql`(1)`)
      .where(sql`${table.status} = 'running'`),
    index("backup_runs_started_at_idx").on(desc(table.startedAt), desc(table.id)),
  ],
);

export const backupItems = pgTable(
  "backup_items",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => backupRuns.id, { onDelete: "cascade" }),
    bindingId: uuid("binding_id"),
    projectId: uuid("project_id"),
    serverId: uuid("server_id"),
    /** db | file | dir | registry */
    targetKind: text("target_kind").notNull(),
    declaredPath: text("declared_path").notNull(),
    /** succeeded | failed | skipped */
    status: text("status").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    artifactId: uuid("artifact_id"),
    /** 平台写的人话，不含服务器路径与原始 stderr（规格 BK-04）。 */
    reason: text("reason").notNull().default(""),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("backup_items_kind_check", sql`${table.targetKind} in ('db', 'file', 'dir', 'registry')`),
    check("backup_items_status_check", sql`${table.status} in ('succeeded', 'failed', 'skipped')`),
    index("backup_items_run_id_idx").on(table.runId),
    // 供 backupSummaryOf 毫秒级查询某绑定最近一次失败时刻（DM-50）。
    index("backup_items_binding_failed_idx")
      .on(table.bindingId, desc(table.finishedAt))
      .where(sql`${table.status} = 'failed'`),
  ],
);

export const backupArtifacts = pgTable(
  "backup_artifacts",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => backupRuns.id, { onDelete: "cascade" }),
    bindingId: uuid("binding_id"),
    projectId: uuid("project_id"),
    serverId: uuid("server_id"),
    /** db | file | dir | registry */
    targetKind: text("target_kind").notNull(),
    declaredPath: text("declared_path").notNull(),
    /** 仅 basename，绝不存绝对路径（规格 BK-04）。 */
    fileName: text("file_name").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    /** retained | pruned */
    status: text("status").notNull().default("retained"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    prunedAt: timestamp("pruned_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "backup_artifacts_kind_check",
      sql`${table.targetKind} in ('db', 'file', 'dir', 'registry')`,
    ),
    check("backup_artifacts_status_check", sql`${table.status} in ('retained', 'pruned')`),
    // 供 backupSummaryOf 与保留轮换查询使用。
    index("backup_artifacts_binding_retained_idx")
      .on(table.bindingId, desc(table.createdAt))
      .where(sql`${table.status} = 'retained'`),
    index("backup_artifacts_created_at_idx").on(desc(table.createdAt), desc(table.id)),
  ],
);
