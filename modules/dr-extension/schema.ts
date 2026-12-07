import { desc, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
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
 * 异地容灾两张表（规格 DR-05、DR-09..DR-14，2026-12-07）。
 * 零内部 import（架构闸 module-dr-extension-schema-depends-on-nothing-internal）；
 * 不对工程/服务器/绑定/备份产物建外键，确保删工程与修剪备份不被容灾历史阻塞。
 */
export const drRuns = pgTable(
  "dr_runs",
  {
    id: uuid("id").primaryKey(),
    /** 固定 'manual'，数据库 CHECK 约束禁止任何自动触发（规格 DR-09）。 */
    trigger: text("trigger").notNull().default("manual"),
    /** 适配器标识，默认 COS 实现为 'cos'。 */
    provider: text("provider").notNull(),
    /** <provider>:<bucket>:<region>:<prefix> 非密钥目标指纹，用于隔离多桶/多前缀新鲜度。 */
    targetFingerprint: text("target_fingerprint").notNull(),
    /** running | succeeded | partial | failed | interrupted */
    status: text("status").notNull(),
    force: boolean("force").notNull().default(false),
    projectId: uuid("project_id"),
    createdById: uuid("created_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    totalItems: integer("total_items").notNull().default(0),
    completedItems: integer("completed_items").notNull().default(0),
    succeededCount: integer("succeeded_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    skippedCount: integer("skipped_count").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    uploadedBytes: bigint("uploaded_bytes", { mode: "number" }).notNull().default(0),
    /** 进行中当前处理项的脱敏标签（如 "db · data/app.db"），终态清空。 */
    currentLabel: text("current_label").notNull().default(""),
    summary: text("summary").notNull().default(""),
  },
  (table) => [
    check("dr_runs_trigger_check", sql`${table.trigger} = 'manual'`),
    check(
      "dr_runs_status_check",
      sql`${table.status} in ('running', 'succeeded', 'partial', 'failed', 'interrupted')`,
    ),
    check("dr_runs_counts_check", sql`${table.totalItems} >= 0 and ${table.completedItems} >= 0`),
    check("dr_runs_bytes_check", sql`${table.totalBytes} >= 0 and ${table.uploadedBytes} >= 0`),
    // 全平台单飞互斥：至多一条处于 running 态（规格 DR-10）。
    uniqueIndex("dr_runs_one_running")
      .on(sql`(1)`)
      .where(sql`${table.status} = 'running'`),
    index("dr_runs_started_at_idx").on(desc(table.startedAt), desc(table.id)),
    index("dr_runs_target_status_idx").on(
      table.targetFingerprint,
      table.status,
      desc(table.finishedAt),
    ),
  ],
);

export const drItems = pgTable(
  "dr_items",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => drRuns.id, { onDelete: "cascade" }),
    targetFingerprint: text("target_fingerprint").notNull(),
    artifactId: uuid("artifact_id").notNull(),
    bindingId: uuid("binding_id").notNull(),
    projectId: uuid("project_id").notNull(),
    serverId: uuid("server_id").notNull(),
    /** 仅允许 db | file | dir，数据库层硬拒绝 registry（规格 DR-05）。 */
    targetKind: text("target_kind").notNull(),
    declaredPath: text("declared_path").notNull(),
    /** 仅安全 basename（规格 DR-04）。 */
    fileName: text("file_name").notNull(),
    /** 远端对象相对键，仅内部用于判重与成功后修剪，不直接暴露给未脱敏日志。 */
    objectKey: text("object_key").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    sha256: text("sha256").notNull(),
    /** succeeded | failed | skipped */
    status: text("status").notNull(),
    /** 平台写的人话原因，绝不含密钥、路径、URL 或原始 stderr。 */
    reason: text("reason").notNull().default(""),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("dr_items_kind_check", sql`${table.targetKind} in ('db', 'file', 'dir')`),
    check("dr_items_status_check", sql`${table.status} in ('succeeded', 'failed', 'skipped')`),
    index("dr_items_run_id_idx").on(table.runId),
    // 供 pendingArtifactCount 快速判定该目标是否已成功上传过同一 artifactId + sha256。
    index("dr_items_target_artifact_ok_idx")
      .on(table.targetFingerprint, table.artifactId, table.sha256)
      .where(sql`${table.status} = 'succeeded'`),
    // 供成功后按 (bindingId, declaredPath) 列出远端已上传副本并修剪超出 DR_COS_KEEP_COPIES 的旧对象。
    index("dr_items_target_retention_idx")
      .on(table.targetFingerprint, table.bindingId, table.declaredPath, desc(table.finishedAt))
      .where(sql`${table.status} = 'succeeded'`),
  ],
);
