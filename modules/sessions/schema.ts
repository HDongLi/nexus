import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  boolean,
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

/**
 * 会话模块的七张表（设计 04「表」）。只声明表，不依赖本模块的任何别的文件。
 * 五张跟迁移 0004（T-0028），sandboxes 跟迁移 0005（T-0029），assistants 跟迁移 0015（T-0067）；
 * sessions.archived_at 是迁移 0013（T-0065）。
 */

/**
 * 会话：一段对话加它的代理进程的状态（规格「术语」）。
 * kind 是 main、chat、sandbox 三者之一；status 是 stopped、starting、running 三者之一。
 *
 * 「主会话恰一」（A-10）和「聊天位不重名」（A-11）靠库里的部分唯一索引保住，不靠先查再插：
 * 两个请求同时取主会话，只有一个进得来，撞上的那个回已有的（规格 A-10）。
 * created_by_id 只存编号，不建指向账号表的外键：建过会话的账号照样能删（规格 A-10）。
 * last_exit_* 三列合成接口上的 lastExit（at、code、reason），还没有时三列都是空。
 */
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    kind: text("kind").notNull(),
    /** 主会话是空串（规格 A-01 的表：name 主会话是空串）。 */
    name: text("name").notNull(),
    /** 助手编号；还没选定过助手时是空串。 */
    assistant: text("assistant").notNull(),
    /** 只有沙盒会话有值；一个沙盒一个会话（设计 04「表」），可空、唯一。 */
    sandboxId: uuid("sandbox_id"),
    status: text("status").notNull(),
    working: boolean("working").notNull(),
    createdById: uuid("created_by_id"),
    /** 续接用的上下文标识：只透传给代理，平台不解释（设计 04「进程」）。重置时换新（规格 A-19）。 */
    contextId: text("context_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull(),
    lastSeq: integer("last_seq").notNull(),
    lastExitAt: timestamp("last_exit_at", { withTimezone: true }),
    lastExitCode: integer("last_exit_code"),
    lastExitReason: text("last_exit_reason"),
    /**
     * 收起的时刻（2026-12-01 T-0065，迁移 0013；规格 A-75）：收起只把它从清单里拿掉，记录和轨迹都留着。
     * 主会话永远不收起；沙盒会话跟着沙盒走，废弃沙盒时连带收起（A-77、A-57 勘误）。
     * 声明在最后一列：ALTER TABLE ADD COLUMN 只会接在表尾，声明的次序、盘上的次序、迁移快照的次序三处一致
     * （同 sandboxes.merged_by_id）。
     */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    // 主会话恰一：一个工程至多一行 kind='main'（规格 A-10）。
    uniqueIndex("sessions_project_main_unique")
      .on(table.projectId)
      .where(sql`kind = 'main'`),
    // 聊天位不重名：一个工程里没收起的聊天位名字不重复（规格 A-11）。
    // 条件带 archived_at（2026-12-01 T-0065，规格 A-76）：收起之后名字可以再用，照沙盒的「废弃之后名字可以再用」。
    uniqueIndex("sessions_project_chat_name_unique")
      .on(table.projectId, table.name)
      .where(sql`kind = 'chat' and archived_at is null`),
    // 一个沙盒一个会话（设计 04「表」）。Postgres 的唯一索引不把 NULL 算重，普通会话的空值不冲突。
    uniqueIndex("sessions_sandbox_id_unique").on(table.sandboxId),
    // 清单和总览按工程读会话。
    index("sessions_project_id_idx").on(table.projectId),
  ],
);

/**
 * 轨迹的一条（规格 A-33：平台是唯一写者）。联合主键 (session_id, seq) 保住「序号在会话内从 1 连续递增」：
 * 并发写入撞上同号时数据库拒绝，用例按「重读、重试」处理。
 *
 * delivered 记这条用户消息投出去没有——对账时找「没送达的」（规格 A-66）全靠它，不另设队列表。
 * tool 和 callId 只在工具调用和工具结果上有值，其余是空串（规格「路由与总则」）。
 */
export const sessionEntries = pgTable(
  "session_entries",
  {
    sessionId: uuid("session_id").notNull(),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    tool: text("tool").notNull(),
    callId: text("call_id").notNull(),
    senderId: uuid("sender_id"),
    attachments: jsonb("attachments").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    truncated: boolean("truncated").notNull(),
    delivered: boolean("delivered").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.seq] }),
    index("session_entries_session_seq_idx").on(table.sessionId, table.seq),
  ],
);

/**
 * 会话凭据：平台拉起代理时发给它的那串秘密的 SHA-256（规格 A-25）。
 * 作废即删行：进程一结束就删，查无此散列就是 401，不留吊销标记（设计 04「表」，同身份会话的既定做法）。
 */
export const sessionCredentials = pgTable(
  "session_credentials",
  {
    id: uuid("id").primaryKey(),
    sessionId: uuid("session_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("session_credentials_token_hash_unique").on(table.tokenHash),
    // 进程结束时按会话删行、回执入口按散列查行，各走一个索引。
    index("session_credentials_session_id_idx").on(table.sessionId),
  ],
);

/**
 * 附件的元数据（规格 A-39）。文件在 DATA_DIR/attachments/<id><ext>，盘名不用原文件名：
 * 路径分隔符、引号、中文都进不了盘名；原名在 name 里按 A-41 原样保存。
 * 接口的 Attachment 四键里没有路径（A-39 的契约测试盯它）。
 */
export const sessionAttachments = pgTable(
  "session_attachments",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** image 或 file（规格 A-39）。 */
    kind: text("kind").notNull(),
    storedExt: text("stored_ext").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 自净按时间扫（规格 A-43）。
    index("session_attachments_created_at_idx").on(table.createdAt),
  ],
);

/**
 * 完工回执（规格 A-60 到 A-63）。seq 是 bigserial、全平台连续递增（A-62），就是读接口的游标（A-63）。
 * session_id、project_id、sandbox_id 由凭据的会话推出来，不由请求自报（A-60）。
 */
export const receipts = pgTable(
  "receipts",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    sessionId: uuid("session_id").notNull(),
    projectId: uuid("project_id").notNull(),
    sandboxId: uuid("sandbox_id"),
    /** user 或 platform（规格 A-61）。 */
    audience: text("audience").notNull(),
    /** done、blocked、failed 三者之一（规格 A-61）。 */
    status: text("status").notNull(),
    report: text("report").notNull(),
    asks: jsonb("asks").notNull(),
    emits: jsonb("emits").notNull(),
    text: text("text"),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 读回执按工程过滤（A-63）。
    index("receipts_project_id_idx").on(table.projectId),
  ],
);

/**
 * 任务沙盒（规格 A-44…A-59，迁移 0005；merged_by_id 是迁移 0006）。ahead、behind、dirty、state 不存库：
 * 清单按 A-48 现算（设计 04「表」），库里只有身份与几个时间戳。
 *
 * 部分唯一索引 (project_id, task) WHERE discarded_at IS NULL：在役的不重名（A-11、A-46），
 * 废弃之后名字可以再用（A-57）——已合入未废弃的还占着名字（A-46 的 409）。
 */
export const sandboxes = pgTable(
  "sandboxes",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    /** 任务名，按原样保存（规格 A-11）。 */
    task: text("task").notNull(),
    /** 任务分支：nexus-task/<任务名>（设计 04「沙盒与合入」）。 */
    branch: text("branch").notNull(),
    /** 一个沙盒一个会话（设计 04「表」），sessions.sandbox_id 指回来。 */
    sessionId: uuid("session_id").notNull(),
    /** 建沙盒时默认分支指向的提交（A-44：基线是当时的提交）。 */
    baseCommit: text("base_commit").notNull(),
    /** 合入产生的合并提交；没合入是空。 */
    mergeCommit: text("merge_commit"),
    /** 只存编号，不建指向账号表的外键（同 sessions，规格 A-10 的同一条理由）。 */
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    discardedAt: timestamp("discarded_at", { withTimezone: true }),
    /** 上次合入撞冲突的时刻（A-51）；解完没再撞不清掉，收场看 mergedAt。 */
    lastConflictAt: timestamp("last_conflict_at", { withTimezone: true }),
    /**
     * 合入的人（2026-11-29 第 5 片加盖，迁移 0006；设计 05 第 7 条）：人合的是本人，平台合的（队列收尾）是空。
     * 队列靠它发 queue.task.done 里「人合的带合入的人」（规格 Q-24）。同 createdById，不建指向账号表的外键。
     * 声明在最后一列：ALTER TABLE ADD COLUMN 只会接在表尾，声明的次序、盘上的次序、迁移快照的次序三处一致。
     */
    mergedById: uuid("merged_by_id"),
    /**
     * 源自哪段讨论会话（2026-12-10 T-0113，迁移 0030；设计 1A §4）：通道一问答一键转化为沙盒时记录同工程的 main/chat 会话编号。
     * 不建外键约束，不阻碍会话收起或账号清理；追加在表尾与 ALTER TABLE 次序一致。
     */
    sourceSessionId: uuid("source_session_id"),
  },
  (table) => [
    // 在役沙盒不重名；废弃之后名字可以再用（A-57）。
    uniqueIndex("sandboxes_project_task_unique")
      .on(table.projectId, table.task)
      .where(sql`discarded_at is null`),
    // 清单、配额、总览按工程读沙盒。
    index("sandboxes_project_id_idx").on(table.projectId),
  ],
);

/**
 * 助手配置（设计 04b「表」，2026-12-02 T-0067，规格 A-07 勘误；2026-12-10 T-0113 迁移 0030 扩 openhands 与 skills/mcp_servers）：
 * 管理员在设置页增改、存库，库是唯一来路；启动配置 ASSISTANTS 只在表空时灌一次种子。
 *
 * 主键是短名、不是 UUID（别处的编号都是 UUID，这里破例）：会话行上的 assistant 列、路由路径、
 * 试用指引里的「演示助手」都按它认；换成 UUID，种子每次灌出不同的编号，这些全断。
 * adapter 上加检查约束，只许 ndjson、claude-code、openhands 三种。
 * 「至多一个默认」不建库级约束：设默认是一条事务里的「先清后立」，并发两个请求的输家重读后回 200。
 * 不建指向账号表的外键（同会话、沙盒：建过东西的账号照样能删）。
 */
export const assistants = pgTable(
  "assistants",
  {
    /** 短名（^[A-Za-z0-9_-]{1,40}$，规则在 assistant-rules.ts）。 */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** ndjson（通用线协议）、claude-code 或 openhands；检查约束只许这三个值。 */
    adapter: text("adapter").notNull(),
    /** 可执行文件加固定参数（参数数组；openhands 强制为空数组）。 */
    command: jsonb("command").notNull(),
    /** 固定值的环境变量（对象）。值过安检规则层，凭据样式的值进不来（设计 04b 待裁点 1）。 */
    env: jsonb("env").notNull(),
    /** 按名字从平台自己的环境里透传的变量名（数组）。值不进库。 */
    envNames: jsonb("env_names").notNull(),
    /** 留空是空串；对 claude-code 与 openhands 有意义。 */
    model: text("model").notNull(),
    effort: text("effort").notNull(),
    /** 支不支持续接；claude-code 与 openhands 恒为真。 */
    resume: boolean("resume").notNull(),
    isDefault: boolean("is_default").notNull(),
    /** 只存编号，不建指向账号表的外键；种子灌进来的、平台铸的没有创建人，是空。 */
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** 跟同一条 UPDATE 走（比较并交换，真变了才写）。 */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    /** 技能白名单槽位（2026-12-10 T-0113 迁移 0030；仅 openhands 允许非空）。 */
    skills: jsonb("skills").default([]).notNull(),
    /** 受控 MCP 挂载声明槽位（2026-12-10 T-0113 迁移 0030；仅管理员可配、数据库零明文密钥）。 */
    mcpServers: jsonb("mcp_servers").default([]).notNull(),
  },
  (table) => [
    check(
      "assistants_adapter_check",
      sql`${table.adapter} in ('ndjson', 'claude-code', 'openhands')`,
    ),
  ],
);
