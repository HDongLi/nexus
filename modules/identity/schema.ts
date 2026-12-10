import { sql } from "drizzle-orm";
import {
  boolean,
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
 * 身份模块的八张表（设计 01、设计 03「表」、设计 07「表」、设计 P1「表与迁移计划」）。
 * 只声明表，不依赖本模块的任何别的文件。
 */

export const identityUsers = pgTable(
  "identity_users",
  {
    id: uuid("id").primaryKey(),
    /** 按原样保存。查找时不分大小写，所以下面另有一张唯一索引管着「不许两个用户名只差大小写」（规格 I-34）。 */
    username: text("username").notNull(),
    displayName: text("display_name").notNull(),
    /**
     * argon2id 散列串，盐在串里，不另存（规格 I-06）。
     * 为空就是这个账号没有口令：登录时按口令不对处理，和用户名不存在分不出来（规格 I-10）。
     */
    passwordHash: text("password_hash"),
    /** 管理员位。我是谁回的值和访问闸判 admin 级，读的是同一个字段（规格 I-27）。 */
    isAdmin: boolean("is_admin").notNull().default(false),
    /** 为空就是启用。记时间点而不记布尔位，是为了留下「什么时候停用的」。 */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    /** 跨面无口令名单同步来源节点（如 prod-alpha）；本机原生账号恒为 null（2026-12-10 T-0117）。 */
    sourceNode: text("source_node"),
    /** 最近一次跨面同步物化或刷新的时间；本机原生账号恒为 null（2026-12-10 T-0117）。 */
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 应用层会先查一遍再建号；这张索引是库那一层的保证，两个只差大小写的用户名并发建也进不来。
    uniqueIndex("identity_users_username_lower_idx").on(sql`lower(${table.username})`),
  ],
);

export const identitySessions = pgTable(
  "identity_sessions",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => identityUsers.id, { onDelete: "cascade" }),
    /** 令牌的 SHA-256。令牌原文只出现在 cookie 里，库里不存（规格 I-18）。 */
    tokenHash: text("token_hash").notNull().unique(),
    /** 会话签发方式：password、oidc 或 bridge（跨面一次性换票，2026-12-10 T-0117）。 */
    authMethod: text("auth_method").notNull().default("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 上一次续期的时间。不是「上一次使用」：每个请求都写它，等于给每个读请求加一次写（规格 I-22）。 */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 登录时顺手删掉过期的会话行，按过期时间扫。
    index("identity_sessions_expires_at_idx").on(table.expiresAt),
    // 停用账号、改密时按人删会话。
    index("identity_sessions_user_id_idx").on(table.userId),
    check(
      "identity_sessions_auth_method_check",
      sql`${table.authMethod} in ('password', 'oidc', 'bridge')`,
    ),
  ],
);

export const identityLoginFailures = pgTable("identity_login_failures", {
  /** 提交的用户名，转成小写。这是锁定的键（规格 I-12）。 */
  username: text("username").primaryKey(),
  failureCount: integer("failure_count").notNull(),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
  /** 锁到什么时候。为空就是没锁。锁定存在库里，进程重启不清零（规格 I-15）。 */
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

/**
 * 用户组（设计 03「表」，规格 G-25 到 G-30）。组不带角色，只带成员；
 * 「哪个组看得见哪些工程」不在这里，那是工程模块的关系表（规格 G-31）。
 */
export const identityGroups = pgTable(
  "identity_groups",
  {
    id: uuid("id").primaryKey(),
    /** 按去掉首尾空白后的原样（含大小写）保存。查找和查重不分大小写，靠下面这张唯一索引管着（规格 G-25）。 */
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 改名、换成员真的动了才更新（规格 G-28、G-29）。 */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 应用层会先查一遍再建组；这张索引是库那一层的保证：两个只差大小写的组名并发建也进不来（规格 G-25）。
    uniqueIndex("identity_groups_name_lower_idx").on(sql`lower(${table.name})`),
  ],
);

/**
 * 用户组的成员（设计 03「表」）。一个账号可以在多个组里，也可以不在任何组里（规格「术语」）。
 * 删组、删号时成员关系随外键一起没了，不靠应用层一个个组去摘（规格 G-22、G-30）。
 */
export const identityGroupMembers = pgTable(
  "identity_group_members",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => identityGroups.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => identityUsers.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.userId] }),
    // 每个请求认证时要按人取组（设计 03「认证结果带上用户组」），停用不摘组，行一直在（规格 G-17）。
    index("identity_group_members_user_id_idx").on(table.userId),
  ],
);

/**
 * 访问令牌（设计 07「表」，规格 GA-28，2026-12-02）：Git 客户端拿它当口令，只在 Git 端点上是凭据。
 * 库里只存原文的 SHA-256（同会话表）；原文只在建的那一次的响应里出现（规格 GA-29）。
 * 吊销就是删行，不留标记；删号时随外键没，不靠应用层一个个去吊销（规格 GA-11，同 G-22 对会话的做法）。
 * 没有有效期、没有作用域列（规格「明确不做的」）。
 */
export const identityAccessTokens = pgTable(
  "identity_access_tokens",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => identityUsers.id, { onDelete: "cascade" }),
    /** 去掉首尾空白后的名字（规格 GA-27）。同一个账号里可以重名：分得出令牌靠的是行，不是名字。 */
    name: text("name").notNull(),
    /** 原文的 SHA-256，六十四位十六进制（规格 GA-28）。 */
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 上一次在 Git 端点上通过认证的时间；从没用过为空（规格 GA-32）。 */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    // 清单按人读、新的在前（规格 GA-30）。
    index("identity_access_tokens_user_id_created_at_idx").on(table.userId, table.createdAt),
  ],
);

/**
 * 外部 OIDC 身份绑定（设计 P1「表与迁移计划」，规格 PA-18、PA-21、PA-22，2026-12-06）。
 * `(issuer, subject)` 到本地账号 `user_id` 的一对一映射；同一账号在同一个 issuer 下至多绑定一条。
 */
export const identityOidcLinks = pgTable(
  "identity_oidc_links",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => identityUsers.id, { onDelete: "cascade" }),
    /** 规范化后的发行者基址（去掉末尾斜杠），与 subject 构成全局外部主键。 */
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    externalUsername: text("external_username").notNull().default(""),
    externalDisplayName: text("external_display_name").notNull().default(""),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("identity_oidc_links_issuer_subject_idx").on(table.issuer, table.subject),
    uniqueIndex("identity_oidc_links_user_issuer_idx").on(table.userId, table.issuer),
  ],
);

/**
 * OIDC 登录往返的状态票（设计 P1「表与迁移计划」，规格 PA-12、PA-14、PA-15，2026-12-06）。
 * 持久化落库替代旧进程内存 `_STATES`；核销走单条原子 `DELETE ... RETURNING`。
 */
export const identityOidcStates = pgTable(
  "identity_oidc_states",
  {
    /** 随机 state 的 SHA-256（六十四位小写十六进制），库里不存明文 state。 */
    stateHash: text("state_hash").primaryKey(),
    /** PKCE S256 code_verifier（48 字节随机 base64url），核销即删。 */
    codeVerifier: text("code_verifier").notNull(),
    /** 已过防开放重定向校验的站内回跳路径。 */
    nextPath: text("next_path").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("identity_oidc_states_expires_at_idx").on(table.expiresAt)],
);
