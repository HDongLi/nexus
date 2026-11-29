import { identityGroups } from "@nexus/identity";
import { sql } from "drizzle-orm";
import {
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
 * 服务器模块的三张表（设计 06a「表」，2026-11-30）。只声明表，不依赖本模块的任何别的文件。
 *
 * 旧系统的登记表是平台配置文件里的一个数组（规格 RL-10 的来源）：整表回写、改名迁钥匙、验活开关、机间钥匙都住在那一行里。
 * 新版一台一行、按编号引用；名字是给人看的，以后可能允许改（规格 RL-11）。
 */
export const servers = pgTable(
  "servers",
  {
    id: uuid("id").primaryKey(),
    /** 按原样保存，大小写不动。查重不分大小写，靠下面那张唯一索引管着（规格 RL-11）。 */
    name: text("name").notNull(),
    /** 入口地址的规范形式；空串是没有（规格 RL-12）。 */
    baseUrl: text("base_url").notNull(),
    /** 零到两个码点；空串是没有。 */
    avatar: text("avatar").notNull(),
    /** 按原样保存；空串是没有。 */
    note: text("note").notNull(),
    /** ok、unreachable、unknown 三者之一。建出来是 unknown（规格 RL-10、RL-21）。 */
    reachability: text("reachability").notNull().default("unknown"),
    /** 最近一次验活的时刻；从没探过是空（规格「路由与总则」的 Server）。 */
    reachabilityCheckedAt: timestamp("reachability_checked_at", { withTimezone: true }),
    /** 上一次验活通的时刻；从没通过是空（2026-11-30 勘误加的第十个键）。 */
    lastReachableAt: timestamp("last_reachable_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 建成时等于创建时间；登记的内容真的变了、验活翻转了才动（规格 RL-17）。 */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 应用层不先查后写；名字不分大小写全平台唯一靠库（规格 RL-11、RL-18）。
    uniqueIndex("servers_name_lower_idx").on(sql`lower(${table.name})`),
    // 只许那三个值：写错了在库这一层就被拦下。
    check(
      "servers_reachability_check",
      sql`${table.reachability} in ('ok', 'unreachable', 'unknown')`,
    ),
  ],
);

/**
 * 连接档案和应用根目录，一台至多一行；第一次 PUT settings 才插（没配就是没有行）。
 * 为什么和 servers 分一张表（设计 06a「表」）：非管理员的清单和详情读不出这两样，是结构上读不到，
 * 不靠映射函数记得剥。三个连接列可空：管理员可以只配应用根目录、不配档案（「有档案」看 conn_host 是不是空）。
 * 部署钥匙不在这里：它是平台的配置，只交给 ssh 去读（规格 RL-14）。
 */
export const serverSettings = pgTable("server_settings", {
  serverId: uuid("server_id")
    .primaryKey()
    .references(() => servers.id, { onDelete: "cascade" }),
  /** 那台服务器上的登录名，不是本平台的账号：不建指向账号表的引用。 */
  connUser: text("conn_user"),
  connHost: text("conn_host"),
  connPort: integer("conn_port"),
  /** 这台服务器上的应用根目录；空串是没配。 */
  appRoot: text("app_root").notNull(),
});

/**
 * 「哪个用户组看得见哪些服务器」的关系（规格 RL-15、RL-16）。这份关系归服务器模块；
 * 组本身归身份模块：这里的组编号引用身份模块出口导出的表定义，不伸进它的内部文件（ADR 0006 决定 1）。
 * 两处都随删：删服务器时认领关系随约束没（规格 RL-19），删组时也一样、没有本模块的代码参与（规格 RL-16、RL-63）。
 * 第二波的 bindings 表对上面 servers 表另建引用约束（不许删），迁移 0010 归它。
 */
export const groupServers = pgTable(
  "group_servers",
  {
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    groupId: uuid("group_id")
      .notNull()
      .references(() => identityGroups.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.serverId, table.groupId] }),
    // 按组读、整体替换都走这个索引（设计 06a「表」）。
    index("group_servers_group_id_idx").on(table.groupId),
  ],
);
