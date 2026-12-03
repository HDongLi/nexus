import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 工程文档模块的表：上传记录（设计 10「表」，2026-12-03 T-0091）。只声明表，不依赖本模块的任何别的文件。
 *
 * 工程编号**只存编号、不建外键**（设计 10 裁决 1）：工程删掉之后上传记录和文档目录都先留着，等事件投递接上之后
 * 订阅工程删除事件自己清（规格 PD-47 的勘误）。带「不许删」的外键会让传过文件的工程永远删不掉。
 * 创建人的编号同理不建外键：建过上传的账号照样能删。表里没有「盘上位置」列：位置由工程编号和 path 算出来（规格 PD-04）。
 */
export const projectDocsUploads = pgTable(
  "project_docs_uploads",
  {
    id: uuid("id").primaryKey(),
    /** 同一毫秒里先后开的两条靠它分先后（队列的 enqueue_seq 是先例）；接口上没有它。 */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    projectId: uuid("project_id").notNull(),
    /** 相对路径（规格 PD-07 归一之后的）。 */
    path: text("path").notNull(),
    declaredBytes: bigint("declared_bytes", { mode: "number" }).notNull(),
    /** 最近一次回报的已收字节；收口之前以盘上的为准（规格 PD-11）。 */
    receivedBytes: bigint("received_bytes", { mode: "number" }).notNull().default(0),
    /** uploading、done、failed、canceled 四者之一（库上的检查约束）。 */
    status: text("status").notNull(),
    /** 一句人话，没有就是空串。 */
    reason: text("reason").notNull().default(""),
    createdById: uuid("created_by_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 活动时刻：开传、追加、收口尝试都写它；清扫按它判「没动静」（规格 PD-39）。接口上没有它。 */
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "project_docs_uploads_status_check",
      sql`${table.status} in ('uploading', 'done', 'failed', 'canceled')`,
    ),
    // 一条路径同一时刻至多一条上传中的记录（规格 PD-15）。靠库，不靠先查后写。
    uniqueIndex("project_docs_uploads_one_open_per_path")
      .on(table.projectId, table.path)
      .where(sql`${table.status} = 'uploading'`),
    // 「这个路径最新的一条」（规格 PD-14）、清扫的两句（规格 PD-39、PD-40）各走一条索引。
    index("project_docs_uploads_latest_idx").on(table.projectId, table.path, table.seq),
    index("project_docs_uploads_idle_idx")
      .on(table.lastActiveAt)
      .where(sql`${table.status} = 'uploading'`),
    index("project_docs_uploads_settled_idx")
      .on(table.finishedAt)
      .where(sql`${table.status} <> 'uploading'`),
  ],
);

export type UploadRow = typeof projectDocsUploads.$inferSelect;
export type NewUploadRow = typeof projectDocsUploads.$inferInsert;

/** 库上只许这四个值；接口上的 UploadRecord.status 就是它。 */
export const UPLOAD_STATUSES = ["uploading", "done", "failed", "canceled"] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];
