import { desc, sql } from "drizzle-orm";
import {
  bigserial,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 意见模块的三张表（设计 11「表」，规格 FB-07、FB-10、FB-12；迁移 0018_feedback，drizzle-kit 生成）。
 * 只声明表，不依赖本模块的任何别的文件。
 *
 * 不建指向工程表的外键（题 7）：意见比工程活得久，工程删了意见照旧挂着它的编号——同发布记录的记法（规格 RL-59）。
 * 也不建指向账号表的外键：提交人、分拣人都只记账号编号，建过意见的账号照样能删（同队列、会话的记法）。
 * 时间线与点赞对意见表的引用是同一模块内的从属关系（ADR 0006 决定 1）：级联——意见本来不删，只是为了完整。
 */

/** 意见：某个人对某个工程提的一件事。 */
export const feedbackItems = pgTable(
  "feedback_items",
  {
    id: uuid("id").primaryKey(),
    /** 只存编号，不建外键：工程删了，意见仍挂着它（题 7）。 */
    projectId: uuid("project_id").notNull(),
    /** 提交人的账号编号；不建外键。 */
    createdById: uuid("created_by_id").notNull(),
    /** bug、idea、question 三者之一（规格术语表）。 */
    type: text("type").notNull(),
    /** 正文，去掉首尾空白后原样保存，不截、不改（设计 11「提交」）。只存这一处（规格 FB-10）。 */
    text: text("text").notNull(),
    /** pending、questioned、queued、done、rejected 五者之一（规格 FB-16）。 */
    status: text("status").notNull(),
    /** 此刻指着的队列任务；没有是空。不建外键：任务的行平台从不删，意见回到待分拣时清掉它。 */
    taskId: uuid("task_id"),
    /** 完结那次合入的提交；要么空，要么四十位小写十六进制（同发布记录的提交号）。 */
    mergeCommit: text("merge_commit"),
    /** 赞的人数，记在行上，和点赞表在同一个事务里改（设计 11「表」的 SQL 要点）。 */
    likeCount: integer("like_count").notNull().default(0),
    /** 跨面汇聚来源生产节点短名（本机直提恒为 null，2026-12-10 T-0117）。 */
    sourceNode: text("source_node"),
    /** 源生产节点上的意见单编号（本机直提恒为 null，2026-12-10 T-0117）。 */
    remoteFeedbackId: uuid("remote_feedback_id"),
    /** 创建时间和更新时间：提交时相同；只有状态变了才改更新时间（设计 11「更新时间」）。 */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("feedback_items_type_check", sql`${table.type} in ('bug', 'idea', 'question')`),
    check(
      "feedback_items_status_check",
      sql`${table.status} in ('pending', 'questioned', 'queued', 'done', 'rejected')`,
    ),
    check(
      "feedback_items_merge_commit_check",
      sql`${table.mergeCommit} is null or ${table.mergeCommit} ~ '^[0-9a-f]{40}$'`,
    ),
    check("feedback_items_like_count_check", sql`${table.likeCount} >= 0`),
    uniqueIndex("feedback_items_remote_source_unique")
      .on(table.sourceNode, table.remoteFeedbackId)
      .where(sql`${table.sourceNode} is not null and ${table.remoteFeedbackId} is not null`),
    // 「我的意见」按提交人读，新的在前。
    index("feedback_items_creator_idx").on(
      table.createdById,
      desc(table.createdAt),
      desc(table.id),
    ),
    // 意见池按创建时间读，新的在前。
    index("feedback_items_pool_idx").on(desc(table.createdAt), desc(table.id)),
    // 计数、按状态筛、对账（已进队列的本来就少，不另建按任务的索引）。
    index("feedback_items_status_idx").on(table.status),
  ],
);

/** 时间线：一条意见底下一条条的记录，旧的在前。 */
export const feedbackPosts = pgTable(
  "feedback_posts",
  {
    id: uuid("id").primaryKey(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => feedbackItems.id, { onDelete: "cascade" }),
    /**
     * 库发的序号：时间线按它排，不按 at——注入的时钟不动时同一条意见下几条的 at 相同，按时间排不出先后
     * （队列第 5 片审查 D-07 的同一个坑）。
     */
    seq: bigserial("seq", { mode: "number" }),
    /** user、answer、notice、internal 四者之一（规格术语表）。 */
    kind: text("kind").notNull(),
    /** 谁写的；平台写的通知是空。不建外键。 */
    createdById: uuid("created_by_id"),
    /** 跨面同步幂等源端帖子编号（本机直写恒为 null，2026-12-10 T-0117）。 */
    remotePostId: uuid("remote_post_id"),
    text: text("text").notNull(),
    /** 照记的时刻，给人看；排序靠 seq。 */
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "feedback_posts_kind_check",
      sql`${table.kind} in ('user', 'answer', 'notice', 'internal')`,
    ),
    index("feedback_posts_item_seq_idx").on(table.itemId, table.seq),
    uniqueIndex("feedback_posts_remote_post_unique")
      .on(table.itemId, table.remotePostId)
      .where(sql`${table.remotePostId} is not null`),
  ],
);

/** 点赞：一个人在一条意见上至多一个，靠联合主键（规格 FB-12）。名单不出接口。 */
export const feedbackLikes = pgTable(
  "feedback_likes",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => feedbackItems.id, { onDelete: "cascade" }),
    /** 赞的人的账号编号；不建外键——账号删了赞留着，和已删账号的赞分不出，也无害。 */
    userId: uuid("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.userId] })],
);
