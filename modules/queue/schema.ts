import { sandboxes } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 队列模块的一张表（设计 05「表」，规格 Q-07、Q-12、Q-51）。只声明表，不依赖本模块的任何别的文件。
 *
 * 2026-11-29 定：十六列对应接口上的十六个键，另有派发器的账（不进接口）：派发在途、连续没派成的次数、
 * 空闲起算、回执游标、冲突轮数、合入失败数、转等人那刻的会话序号、收场后待处置的沙盒与处置时刻。
 * 2026-11-30（T-0043，审查 D-03）加第十七个键 waiting_receipt_seq：触发等人的那份回执的序号。
 * 2026-12-03（T-0044，审查 D-07）加入队次序 enqueue_seq：同一毫秒里连着入队的几条靠它分先后（不进接口）。
 *
 * 任务对沙盒的指向只存在这里：哪个沙盒是哪个任务的，只有队列用（ADR 0006 决定 3），跟任务住在一起、
 * 和任务的写入在同一个事务里生效。两个沙盒列都对会话模块出口导出的表定义建引用约束（决定 1）：
 * 不许删，不级联——队列不读会话模块的表，库替两个模块把关（Q-51）。
 * 创建人只存编号，不建指向账号表的外键：建过任务的账号照样能删（规格 A-10 的同一条理由）。
 */
export const queueTasks = pgTable(
  "queue_tasks",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    /** 任务说明，去掉首尾空白后原样保存，不截、不改（规格 Q-08）。 */
    text: text("text").notNull(),
    /** low、normal、high 三者之一（规格 Q-11）。 */
    priority: text("priority").notNull(),
    /** 置顶的时刻；再置顶就更新，它排到其它置顶任务的前面（规格 Q-40）。 */
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    /** queued、running、waiting、done、failed、canceled 六者之一（规格 Q-13）。 */
    status: text("status").notNull(),
    /** 给人看的一句话：它现在为什么停在这里；没有就是空串。文案不固定，页面不解析它。 */
    reason: text("reason").notNull(),
    /** 触发入队的账号编号；平台自己触发的（没有账号）是空（编排者 2026-11-29 裁决 3）。 */
    createdById: uuid("created_by_id"),
    /** 从哪条路进来的：经路由的是 api，平台内别的模块是它的模块名（规格 Q-10）。 */
    source: text("source").notNull(),
    /** 判重键；不带就是空（规格 Q-12）。 */
    dedupeKey: text("dedupe_key"),
    /** 尝试次数，从 1 起；人工重试加一（规格 Q-42）。 */
    attempt: integer("attempt").notNull(),
    /** 这一回派发用的沙盒；还没派、或人工重试清掉之后是空。引用约束：不许删，不级联。 */
    sandboxId: uuid("sandbox_id").references(() => sandboxes.id, { onDelete: "restrict" }),
    /** 合入产生的合并提交；没有是空。 */
    mergeCommit: text("merge_commit"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),

    // ---- 派发器的账（不进接口，设计 05「表」）----
    /**
     * 入队次序：库在插入那一刻给的号，全表连续递增，只用来分「同一毫秒里」的先后（2026-12-03 T-0044，审查 D-07）。
     * 入队时刻只记到毫秒；同一毫秒里连着入队的几条（平台内的模块批量入队、测试里时钟不动都会这样）原先按编号定先后，
     * 编号是随机的，清单里的次序就不等于入队的先后。现在不同毫秒的照旧看 created_at，同一毫秒里的按它排。
     * 人工重试不动它：回到排队的任务仍按原先入队的先后排（规格 Q-42 没改 created_at，这里一样）。
     * 迁移给已有的行按 (created_at, id) 补号，老数据的可见次序不变。
     */
    enqueueSeq: bigserial("enqueue_seq", { mode: "number" }),
    /**
     * 这一次派发尝试开始记账的时刻（先记账，写在发话之前；原注释说成「说明发出去的时刻」，
     * 2026-11-30 T-0041 订正）。非空而状态还是排队，就是「派发在途」——话确实发出去了、还在等就绪
     * （T-0041 起发话不成、各拍读到停了或超时都会清掉它）：占着这个工程的在跑位，也是 60 秒就绪窗的起点。
     */
    dispatchStartedAt: timestamp("dispatch_started_at", { withTimezone: true }),
    /** 连续没派成的次数，满了置失败（规格 Q-21）。 */
    dispatchFailures: integer("dispatch_failures").notNull(),
    /** 不在处理中的起算时刻（规格 Q-28）：派发完成时置成派发时刻，看到在处理就清空。 */
    idleSince: timestamp("idle_since", { withTimezone: true }),
    /** 回执游标：最后处理到哪个序号（规格 Q-33）。发任务说明之前先记下那时的最大序号。 */
    receiptSeq: bigint("receipt_seq", { mode: "number" }).notNull(),
    /** 冲突第几轮（规格 Q-27）、合入连续失败几次（规格 Q-24）。回到在跑就清零。 */
    conflictRounds: integer("conflict_rounds").notNull(),
    mergeFailures: integer("merge_failures").notNull(),
    /** 转等人那一刻会话的 lastSeq，之后才有真人条目才算「有人回了话」（规格 Q-32）。 */
    waitingSeq: integer("waiting_seq"),
    /**
     * 触发等人的那份受阻回执的序号（接口上的 waitingReceiptSeq，2026-11-30 T-0043，审查 D-03）：
     * 因受阻回执进等人时写，页面按它只取那一份回执来列要裁决的事；因别的原因进等人是空。
     * 回到在跑、人工重试时清空。和上面的 receipt_seq（回执游标：最后处理到哪个序号）不是一回事，别混用。
     * 序号是全库的 bigserial，同回执表的 seq。
     */
    waitingReceiptSeq: bigint("waiting_receipt_seq", { mode: "number" }),
    /**
     * 收场后待处置的沙盒、处置完的时刻。和 sandbox_id 分开：重试会清掉后者，前者要留到处置完
     * （规格 Q-35、Q-42）。同一个引用约束。
     */
    disposeSandboxId: uuid("dispose_sandbox_id").references(() => sandboxes.id, {
      onDelete: "restrict",
    }),
    disposedAt: timestamp("disposed_at", { withTimezone: true }),
    /**
     * 源自哪段讨论会话（2026-12-10 T-0113，迁移 0030；设计 1A §4）：入队时可选记录同工程的 main/chat 会话编号，
     * 派发建沙盒时原样透传到 sandboxes.source_session_id。不建外键约束。
     */
    sourceSessionId: uuid("source_session_id"),
  },
  (table) => [
    // 判重（规格 Q-12）：同一工程里没收场的任务中，键相同的就是同一件活。已收场的不挡新的。
    // Postgres 的唯一索引不把 NULL 算重，不带键的不判重。
    uniqueIndex("queue_tasks_dedupe_unique")
      .on(table.projectId, table.dedupeKey)
      .where(sql`dedupe_key is not null and status in ('queued', 'running', 'waiting')`),
    // 清单、派发器的一拍、可见性判定都按工程读任务。
    index("queue_tasks_project_status_idx").on(table.projectId, table.status),
  ],
);
