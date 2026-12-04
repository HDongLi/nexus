import { deployBindings } from "@nexus/deploy";
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { AuditShape, DataStateShape, DeclarationShape } from "./schemas.ts";

/**
 * 数据地图的两张表（设计 13「表」，2026-12-04 T-0097；迁移 data_map）。只声明表，不依赖本模块别的文件
 * （只为列里 JSON 的类型引一声契约形状）。
 *
 * 引用约束照 ADR 0006 决定 1：只引用**别的模块出口导出的表定义**——落点的绑定编号引用发布模块的绑定表、随绑定删
 * （规格 DM-37：绑定移除了，库把这一行连同结果一起带走；本模块不写发布模块的表，同「服务器删了认领关系随约束删掉」的先例）。
 * 工程编号、服务器编号只存编号、不建外键：绑定在它们就在，绑定没了这一行先跟着没；两列只是给读路径省一次联表。
 */

/**
 * 落点：一条绑定一行，量到的结果整行换掉、没有历史（设计 13「表」）。「量不到」的那一轮不换 paths 和 measured_at（规格 DM-35），
 * 审计量不出来不清发现（规格 DM-44 勘误）——所以三个 jsonb 各有各的写法，见 repo.ts。
 */
export const dataMapLocations = pgTable(
  "data_map_locations",
  {
    bindingId: uuid("binding_id")
      .primaryKey()
      .references(() => deployBindings.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    serverId: uuid("server_id").notNull(),
    /** 读声明用的那个提交（绑定上发成的提交）。 */
    deployedCommit: text("deployed_commit").notNull().default(""),
    /** 上一次量到结果的时刻；从没量到是空。 */
    measuredAt: timestamp("measured_at", { withTimezone: true }),
    /** 最近一轮没量成的原因，一句人话；量成了是空串。 */
    problem: text("problem").notNull().default(""),
    declaration: jsonb("declaration").$type<DeclarationShape>().notNull(),
    paths: jsonb("paths").$type<DataStateShape[]>().notNull(),
    audit: jsonb("audit").$type<AuditShape>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("data_map_locations_project_idx").on(table.projectId)],
);

/**
 * 只有一行（id 恒为 1）：最近一轮测量开始的时刻，给读接口的 generatedAt。一轮里一台服务器都没连上也算一轮，
 * 从各落点的 measured_at 推不出来（那一轮不写 measured_at），所以单独落库（设计 13「表」）。
 */
export const dataMapRounds = pgTable("data_map_rounds", {
  id: integer("id").primaryKey(),
  /** 一轮都没跑过是空（接口上的 generatedAt 是空串）。 */
  startedAt: timestamp("started_at", { withTimezone: true }),
});

export type LocationRow = typeof dataMapLocations.$inferSelect;
export type NewLocation = typeof dataMapLocations.$inferInsert;
