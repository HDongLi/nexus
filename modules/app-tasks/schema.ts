import { projects } from "@nexus/projects";
import { desc, sql } from "drizzle-orm";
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
 * 托管应用任务投递令牌表（AT-05..AT-08、AT-14，设计 P4，2026-12-07）。
 * 零内部 import（架构闸 schema-depends-on-nothing-internal）。
 * project_id 对工程表建 ON DELETE CASCADE 外键：删除工程自动清理令牌、不阻塞工程删除（ADR 0006 决定 1/4）。
 * created_by_id 不建外键：签发过令牌的管理员账号删除不受阻。
 */
export const appTaskTokens = pgTable(
  "app_task_tokens",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** 64 位小写十六进制 SHA-256 散列，绝不存明文。 */
    tokenHash: text("token_hash").notNull().unique(),
    /** 明文前 14 位展示前缀（nx_task_ + 6 位随机字符）。 */
    tokenPrefix: text("token_prefix").notNull(),
    /** 每 UTC 分钟上限（1..1000），null 表示不限。 */
    rateLimitPerMinute: integer("rate_limit_per_minute"),
    /** 每 UTC 自然日新建入队上限（1..10000），null 表示不限。 */
    dailyLimit: integer("daily_limit"),
    /** 当前分钟窗口键 YYYY-MM-DDTHH:MM（UTC）；空串表示尚未使用。 */
    minuteWindow: text("minute_window").notNull().default(""),
    minuteCount: integer("minute_count").notNull().default(0),
    /** 当前自然日窗口键 YYYY-MM-DD（UTC）；空串表示尚未使用。 */
    dailyWindow: text("daily_window").notNull().default(""),
    dailyCount: integer("daily_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 同工程内令牌名称不区分大小写唯一（AT-05、AT-06）。
    uniqueIndex("app_task_tokens_project_name_lower_idx").on(
      table.projectId,
      sql`lower(${table.name})`,
    ),
    index("app_task_tokens_project_created_idx").on(table.projectId, desc(table.createdAt)),
    check(
      "app_task_tokens_rate_minute_check",
      sql`${table.rateLimitPerMinute} is null or (${table.rateLimitPerMinute} >= 1 and ${table.rateLimitPerMinute} <= 1000)`,
    ),
    check(
      "app_task_tokens_daily_limit_check",
      sql`${table.dailyLimit} is null or (${table.dailyLimit} >= 1 and ${table.dailyLimit} <= 10000)`,
    ),
    check("app_task_tokens_minute_count_check", sql`${table.minuteCount} >= 0`),
    check("app_task_tokens_daily_count_check", sql`${table.dailyCount} >= 0`),
  ],
);

export type AppTaskTokenRow = typeof appTaskTokens.$inferSelect;
export type NewAppTaskTokenRow = typeof appTaskTokens.$inferInsert;
