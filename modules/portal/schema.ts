import { projects } from "@nexus/projects";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 门户模块唯一一张表（设计 P2「表与迁移计划」，2026-12-06 W2-P2-BE）。
 * 不依赖本模块的任何内部文件；对工程表建 ON DELETE CASCADE 外键，删工程自动级联清理且不阻挡删工程（AP-10）。
 */
export const portalAppEntries = pgTable(
  "portal_app_entries",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    entryMode: text("entry_mode").notNull().default("subpath"),
    subpath: text("subpath").notNull().default(""),
    /**
     * 仅在 entry_mode = 'subpath' 时存小写生效子路径（subpath 非空则取之，否则取工程 slug），
     * 供唯一索引并发防撞；entry_mode = 'external' 时为 null。
     */
    effectiveSubpath: text("effective_subpath"),
    externalUrl: text("external_url").notNull().default(""),
    icon: text("icon").notNull().default(""),
    description: text("description").notNull().default(""),
    // 2026-12-11 T-0123（迁移 0035）：企业业务域分组，空串表示未分组。
    category: text("category").notNull().default(""),
    published: boolean("published").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    /** 不建外键：改过入口的管理员账号删除不受阻。 */
    updatedById: uuid("updated_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("portal_app_entries_mode_check", sql`${table.entryMode} in ('subpath', 'external')`),
    uniqueIndex("portal_app_entries_subpath_unique")
      .on(table.effectiveSubpath)
      .where(sql`${table.effectiveSubpath} is not null`),
  ],
);

export type PortalEntryRow = typeof portalAppEntries.$inferSelect;
export type NewPortalEntry = typeof portalAppEntries.$inferInsert;
