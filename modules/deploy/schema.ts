import { projects } from "@nexus/projects";
import { servers } from "@nexus/servers";
import { desc, sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Declaration } from "./declaration.ts";

/**
 * 发布模块的三张表（设计 06b「表」，2026-11-30；迁移 0010_deploy）。只声明表，不依赖本模块的任何别的文件
 * （只为列的类型引一声 declaration.ts 的类型）。
 *
 * 引用约束都是「对方出口导出的表定义」（ADR 0006 决定 1）：服务器编号引用服务器表、不许删；绑定表的工程编号引用工程表、
 * 随工程删（2026-12-02 随删除工程改，设计 08「表与约束」、迁移 0014：停用的绑定跟着工程走，启用中的在删除前就被挡了）。
 * 服务器编号和发布记录的工程编号都只存编号、不建外键：历史要活得比服务器、比工程久（规格 RL-19、RL-59）。
 */

/** 发布记录上一步的留痕，存成 JSON（接口上翻成 steps 的七项；没有的时间在这里是 null）。 */
export interface StoredStep {
  name: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  reason: string;
}

/**
 * 绑定：某个工程部署在某台服务器上（规格 RL-22）。带启停、自动发布开关、发成的事实、健康。
 * 同一个工程在同一台服务器上只有一条：靠唯一索引，不靠先查后写。
 */
export const deployBindings = pgTable(
  "deploy_bindings",
  {
    id: uuid("id").primaryKey(),
    /** 随工程删（2026-12-02，设计 08「表与约束」）：工程删掉时停用的绑定跟着没，启用中的在删除前就被挡了。 */
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "restrict" }),
    enabled: boolean("enabled").notNull().default(true),
    autoRelease: boolean("auto_release").notNull().default(false),
    /** 这台服务器上最近一次发成的提交；空串是没发成过。 */
    deployedCommit: text("deployed_commit").notNull().default(""),
    deployedAt: timestamp("deployed_at", { withTimezone: true }),
    /** 待发布（规格 RL-32）：默认分支的最新提交和发成的提交不一样。探测每一轮算。 */
    ahead: boolean("ahead").notNull().default(false),
    /** 七者之一：not_deployed、disabled、unreachable、stopped、unhealthy、healthy、unknown（规格 RL-29）。 */
    health: text("health").notNull().default("not_deployed"),
    /** 最近一轮探测的时刻，不论结果。 */
    healthCheckedAt: timestamp("health_checked_at", { withTimezone: true }),
    /** 上一次判成 healthy 的时刻；从没有过是空（接口上的 lastHealthyAt，规格勘误）。 */
    lastHealthyAt: timestamp("last_healthy_at", { withTimezone: true }),
    /** 工程在健康响应里自报的版本（探测每一轮写）；没有是空串。 */
    runningVersion: text("running_version").notNull().default(""),
    /**
     * 发成那一刻健康检查读到的自报版本（接口上的 deployedVersion）；发成那一刻没自报是空串。
     * 「运行的版本和发出去的不一致」拿它做基准，不拿 deployed_commit 比：自报版本号的工程拿版本号对提交号，
     * 永远「不一致」（2026-11-30 真机实弹后改，规格 RL-31 勘误）。
     */
    deployedVersion: text("deployed_version").notNull().default(""),
    /** 最近一条发布记录（成败都算）；没有是空。只存编号，不建外键：发布记录本来就不删。 */
    lastReleaseId: uuid("last_release_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 建成时等于创建时间；开关、启停、探测、发成才动（规格 RL-25）。 */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    // ---- 探测和自动发布的账，不进接口 ----
    /** 连续不是 healthy 的轮数（规格 RL-33）。disabled、not_deployed 不数。 */
    unhealthyRounds: integer("unhealthy_rounds").notNull().default(0),
    /** 最近一次自动发起针对的提交（规格 RL-53：同提交同绑定至多自动发一次）。 */
    autoCommit: text("auto_commit").notNull().default(""),
    /** 最近一次发 deploy.auto.blocked 针对的提交。 */
    autoBlockedCommit: text("auto_blocked_commit").notNull().default(""),
    /** 上次写上服务器的服务单元的散列（设计 06b「七步」的重启一步）。 */
    unitDigest: text("unit_digest").notNull().default(""),
    /**
     * 发成那一版的部署声明。探测每一轮要端口和健康路径：每 60 秒去读一遍裸仓不划算，也过不了
     * 「一轮里每个工程至多一次 git」的验收（规格 RL-32），所以和发成的提交一起落在这里。
     */
    deployedDeclaration: jsonb("deployed_declaration").$type<Declaration>(),
  },
  (table) => [
    uniqueIndex("deploy_bindings_pair_unique").on(table.projectId, table.serverId),
    check(
      "deploy_bindings_health_check",
      sql`${table.health} in ('not_deployed', 'disabled', 'unreachable', 'stopped', 'unhealthy', 'healthy', 'unknown')`,
    ),
  ],
);

/**
 * 发布记录：一次发布一行，不删（规格 RL-59）。在途互斥靠库：两条部分唯一索引让「在跑」的行
 * 同一个工程至多一条、同一台服务器至多一条（规格 RL-37），不靠应用层先查后写。
 */
export const deployReleases = pgTable(
  "deploy_releases",
  {
    id: uuid("id").primaryKey(),
    /** 只存编号，不建外键（2026-12-02 起同 server_id，设计 08「表与约束」）：发布历史要活得比工程久（规格 RL-59、勘误）。 */
    projectId: uuid("project_id").notNull(),
    /** 只存编号，不建外键：历史要活得比服务器久。 */
    serverId: uuid("server_id").notNull(),
    /** 发起那一刻服务器的名字：服务器以后删了，历史还认得（规格的 Release）。 */
    serverName: text("server_name").notNull(),
    /** 绑定被移除之后随约束置空。 */
    bindingId: uuid("binding_id").references(() => deployBindings.id, { onDelete: "set null" }),
    /**
     * 在途的发布占着它那条绑定的位：有在途发布的绑定删不掉（库拒绝，翻成 deploy_release_in_flight）。
     * 收场的同一条更新里置空。
     */
    occupiedBindingId: uuid("occupied_binding_id").references(() => deployBindings.id, {
      onDelete: "restrict",
    }),
    commit: text("commit").notNull(),
    /** person、auto、rollback 三者之一。 */
    trigger: text("trigger").notNull(),
    /** running、succeeded、failed、interrupted 四者之一。 */
    status: text("status").notNull(),
    /** 正在走的那一步；创建那一刻是 fetch，收场时是最后走的那一步。 */
    step: text("step").notNull(),
    /** 一句人话，没有就是空串。 */
    reason: text("reason").notNull().default(""),
    switchedBack: boolean("switched_back").notNull().default(false),
    /**
     * 失败收场是哪一种（编排者 2026-12-01 补充裁定，审查 D-02 之后；规格 RL-45 勘误）：这次发布相对线上是怎么收场的。
     * untouched 线上没动；switched_back 切回了上一版；not_switched_back 切了、没能切回；unconfirmed 切换命令没有带回结果、
     * 也问不出来。失败的和被打断的记录才有值；成功的、在跑的和这一列之前的老记录是空串（迁移 0012 给的缺省）。
     */
    failureKind: text("failure_kind").notNull().default(""),
    /** 人发起时的账号编号，自动发布是空。不建外键：建过发布的账号照样能删。 */
    createdById: uuid("created_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** 七项，次序是常量 STEPS。 */
    steps: jsonb("steps").$type<StoredStep[]>().notNull(),
    /** 发起那一刻平台用 git 算的迁移预告（名字的数组）；算不出是 JSON 的 null。只是给人看的。 */
    pendingMigrations: jsonb("pending_migrations").$type<string[]>(),
  },
  (table) => [
    check("deploy_releases_commit_check", sql`${table.commit} ~ '^[0-9a-f]{40}$'`),
    check("deploy_releases_trigger_check", sql`${table.trigger} in ('person', 'auto', 'rollback')`),
    check(
      "deploy_releases_status_check",
      sql`${table.status} in ('running', 'succeeded', 'failed', 'interrupted')`,
    ),
    check(
      "deploy_releases_failure_kind_check",
      sql`${table.failureKind} in ('', 'untouched', 'switched_back', 'not_switched_back', 'unconfirmed')`,
    ),
    // 在途互斥（规格 RL-37、RL-23）：「在跑」的行，同一个工程至多一条、同一台服务器至多一条。靠库，不靠先查后写。
    uniqueIndex("deploy_releases_one_per_project")
      .on(table.projectId)
      .where(sql`${table.status} = 'running'`),
    uniqueIndex("deploy_releases_one_per_server")
      .on(table.serverId)
      .where(sql`${table.status} = 'running'`),
    // 历史清单按发起时间新的在前（规格 RL-58），游标翻页也走它：设计稿写的是 created_at，表里对应的列是 started_at。
    index("deploy_releases_history_idx").on(desc(table.startedAt), desc(table.id)),
    index("deploy_releases_binding_idx").on(table.bindingId, desc(table.startedAt)),
  ],
);

/** 一步日志的一行：平台写的句子，不带命令的原始输出和服务器上的路径（规格 RL-49）。 */
export const deployReleaseLogs = pgTable(
  "deploy_release_logs",
  {
    releaseId: uuid("release_id")
      .notNull()
      .references(() => deployReleases.id, { onDelete: "restrict" }),
    /** 这条发布内从 1 连续。 */
    seq: integer("seq").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    text: text("text").notNull(),
  },
  (table) => [primaryKey({ columns: [table.releaseId, table.seq] })],
);
