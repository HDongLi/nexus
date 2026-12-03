import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 检查约束的右半边：`列 in ('a', 'b')`。值直接写进语句（sql.raw），不当参数绑：drizzle-kit 生成迁移文件时
 * 参数会落成 `$1` 占位，迁移文件是自己执行的 SQL，没有参数可绑（2026-12-03 生成迁移时实弹）。
 */
const sqlIn = (column: unknown, values: readonly string[]): ReturnType<typeof sql> =>
  sql`${column} in (${sql.raw(values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", "))})`;

/**
 * 数据工单模块的两张表（设计 09「表」，2026-12-03 T-0089；规格 DJ-57、DJ-66、DJ-76）。只声明表，不依赖本模块的任何别的文件。
 *
 * 两张表都不建外键（规格 DJ-76 勘误，设计 09 裁决 1）：`project_id` 只存编号——工单的记录比工程活得久（同 RL-59
 * 自 T-0078 起的口径），带「不许删」的外键的话有过工单的工程就删不掉。`created_by_id`、`last_actor_id`、`server_id`
 * 同理：建过工单的账号照样能删，服务器删了历史还认得 `server_name`。分片会话的 `project_id` 跟工单表一个做法。
 *
 * 没有「暂存路径」列（规格 DJ-05、DJ-57）：文件在暂存盘上的位置由编号和文件名算出来（staging.ts 的纯函数），表里不存路径。
 */

/** 六种状态：收件中、排队、在跑、完成、失败、已取消。 */
export const JOB_STATUSES = [
  "receiving",
  "queued",
  "running",
  "done",
  "failed",
  "canceled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** 两个方向：导入、导出。 */
export const JOB_KINDS = ["ingest", "export"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** 失败的六个来路（规格事件一节的 cause；设计 09「事件」）。 */
export const FAILURE_CAUSES = [
  "not_connected",
  "bad_response",
  "timeout",
  "unreachable",
  "no_artifact",
  "short_read",
] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/**
 * 工单：一个工程的一次导入或导出，加它的状态。
 * `seq` 一列管三件事（设计 09「表」）：兼容面上的整数编号（DJ-66，全平台递增）、派工的先后（DJ-45「按入队先后」）、
 * 清扫时「最近 500 条」的次序。队列模块给 `enqueue_seq` 补过一次号（迁移 0017）就是因为表的物理次序靠不住；
 * 这里一开始就用序列。重试不改序号：它还是最早入队的那条，排在前面。
 */
export const dataJobs = pgTable(
  "data_jobs",
  {
    id: uuid("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    /** 只存编号，不建外键（上面）。 */
    projectId: uuid("project_id").notNull(),
    /** ingest、export 两者之一。 */
    kind: text("kind").$type<JobKind>().notNull(),
    /** 净化过的文件名，不带路径（规格 DJ-13）。 */
    filename: text("filename").notNull(),
    /** 六者之一（JOB_STATUSES）。 */
    status: text("status").$type<JobStatus>().notNull(),
    /** 导入是已收的字节数，导出是成品的大小；没有就是 0。 */
    size: bigint("size", { mode: "number" }).notNull().default(0),
    /** 导入是申报的长度（整包是请求头里的，分片是收口对账的）；导出是 0。 */
    declaredBytes: bigint("declared_bytes", { mode: "number" }).notNull().default(0),
    /** 一句人话，说它现在为什么停在这里；没有就是空串。平台写的，不带路径、不带工程的原文（规格 DJ-05）。 */
    reason: text("reason").notNull().default(""),
    /** 导出的业务参数（一个对象，已剥掉 out_path、filename）；没有是 null。 */
    params: jsonb("params").$type<Record<string, unknown>>(),
    /** 触发的账号编号；平台自己触发的（没有账号）是 null。不建外键。 */
    createdById: uuid("created_by_id"),
    /** 最近一次取消或重试的人。不建外键。 */
    lastActorId: uuid("last_actor_id"),
    /** 整数，从 1 起。 */
    attempt: integer("attempt").notNull().default(1),
    /** 派给哪台服务器时记下的那台的编号；还没派出去、或者派不出去时是空。不建外键。 */
    serverId: uuid("server_id"),
    /** 派出去那一刻那台服务器的名字：服务器以后删了，历史还认得（同发布规格 Release.serverName）。 */
    serverName: text("server_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    /** 收场时刻就是它：完成、失败是各自的时刻，已取消是取消那一刻，启动对账置失败的也是。清扫的 24 小时从它起算。 */
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    check("data_jobs_kind_check", sqlIn(table.kind, JOB_KINDS)),
    check("data_jobs_status_check", sqlIn(table.status, JOB_STATUSES)),
    check("data_jobs_attempt_check", sql`${table.attempt} >= 1`),
    // 序号全平台唯一（bigserial 自带序列；唯一约束照设计 09 的表写明）。
    uniqueIndex("data_jobs_seq_unique").on(table.seq),
    // 领单（取第一条排队的）和计数（在跑的几条）。
    index("data_jobs_status_seq_idx").on(table.status, table.seq),
    // 页面清单按工程。
    index("data_jobs_project_seq_idx").on(table.projectId, table.seq),
  ],
);

/**
 * 分片会话：一次分片上传在平台这边的登记。收口之前它不是工单。
 * 已收到的字节不在表里：盘上的数据文件是真相，探测时 stat 它（规格 DJ-14）。
 */
export const dataJobSessions = pgTable(
  "data_job_sessions",
  {
    /** 32 位十六进制。 */
    id: text("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    filename: text("filename").notNull(),
    /** 申报长度；没申报是 0（收口时不核）。 */
    declaredBytes: bigint("declared_bytes", { mode: "number" }).notNull().default(0),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 开、探测、追加、收口尝试都写它（规格 DJ-21）；过期清扫按它判，不看目录的修改时刻。 */
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("data_job_sessions_last_active_idx").on(table.lastActiveAt)],
);

export type JobRow = typeof dataJobs.$inferSelect;
export type NewJob = typeof dataJobs.$inferInsert;
export type SessionRow = typeof dataJobSessions.$inferSelect;
export type NewSession = typeof dataJobSessions.$inferInsert;
