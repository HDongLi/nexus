import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * 安检的配置表（设计 12「表」，2026-12-03 T-0095）：全平台恰一行。只声明表，不依赖本模块的任何别的文件。
 *
 * 列不带缺省值：缺省值只在代码里一份（`DEFAULT_CONFIG`，规格 IN-09），那一行由模块启动时插入
 * （`INSERT … ON CONFLICT (id) DO NOTHING`）。凭据不在表里（IN-10）：它是运行平台那个账号的环境变量，
 * 模块启动时收进内存，表里、接口上、事件里、日志里都没有它。探活结果、引擎名、最近一次没答上也不进表：
 * 它们是进程里的状态，重启从空开始（设计 12「表」的「不进表的」）。
 */
export const inspectionConfig = pgTable(
  "inspection_config",
  {
    /** 主键；检查约束 `id = 1` 让整张表至多一行。 */
    id: smallint("id").primaryKey(),
    /** 闸：关了，检查件对一切文本放行（规格 IN-14）。 */
    enabled: boolean("enabled").notNull(),
    modelEnabled: boolean("model_enabled").notNull(),
    /** 模型层的基址；空串是没配。 */
    modelUrl: text("model_url").notNull(),
    /** 一次问一次的上界，100 到 30000。 */
    modelTimeoutMs: integer("model_timeout_ms").notNull(),
    /** 疑似线，大于 0、小于 1（开区间）。 */
    modelThreshold: doublePrecision("model_threshold").notNull(),
    /** 真变了才动。 */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("inspection_config_id_check", sql`${table.id} = 1`),
    check(
      "inspection_config_timeout_check",
      sql`${table.modelTimeoutMs} >= 100 and ${table.modelTimeoutMs} <= 30000`,
    ),
    check(
      "inspection_config_threshold_check",
      sql`${table.modelThreshold} > 0 and ${table.modelThreshold} < 1`,
    ),
  ],
);

export type ConfigRow = typeof inspectionConfig.$inferSelect;
export type NewConfigRow = typeof inspectionConfig.$inferInsert;
