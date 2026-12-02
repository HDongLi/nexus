import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, sql, type SQL } from "drizzle-orm";
import {
  receipts,
  sandboxes,
  sessionAttachments,
  sessionCredentials,
  sessionEntries,
  sessions,
} from "./schema.ts";
import { createSandboxRepo, type SandboxRepo } from "./repo-sandboxes.ts";
import { createAssistantRepo, type AssistantRepo } from "./repo-assistants.ts";

/**
 * 本模块唯一写 SQL 的地方（铁律 4）。接口形状是为了换假的测用例、写入后故意抛错验回滚（A-69）；
 * 每个方法都收一个执行者：连接池，或调用方打开的事务。面按迁移拆（0004 会话五张表、0005 沙盒）。
 * 沙盒面 2026-11-29（第 5 片加盖）挪到了 repo-sandboxes.ts，只因为行数上限；接口上仍是一个 SessionsRepo
 * （本文件的接口继承那边的 SandboxRepo），类型从这里照旧转出口。助手表的 SQL 2026-12-02（T-0067）同款住在
 * repo-assistants.ts（接口继承 AssistantRepo）。
 */

export type SessionRow = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type EntryRow = typeof sessionEntries.$inferSelect;
export type NewEntry = typeof sessionEntries.$inferInsert;
export type AttachmentRow = typeof sessionAttachments.$inferSelect;
export type NewAttachment = typeof sessionAttachments.$inferInsert;
export type ReceiptRow = typeof receipts.$inferSelect;
export type NewReceipt = typeof receipts.$inferInsert;
export type { NewSandbox, SandboxPatch, SandboxRow } from "./repo-sandboxes.ts";
export type { AssistantPatch, AssistantRecord, NewAssistant } from "./repo-assistants.ts";

/** appendEntry 的输入：序号和会话编号由方法自己管（seq 原子生成，sessionId 是参数）。 */
export type AppendEntryInput = Omit<NewEntry, "seq" | "sessionId">;

export interface SessionPatch {
  status?: string;
  working?: boolean;
  assistant?: string;
  contextId?: string;
  lastActivityAt?: Date;
  lastExitAt?: Date | null;
  lastExitCode?: number | null;
  lastExitReason?: string | null;
  /** 收起的时刻（2026-12-01 T-0065，规格 A-75）。只写一次：收起没有「取消」。 */
  archivedAt?: Date | null;
}

export interface SessionsRepo extends SandboxRepo, AssistantRepo {
  /** 建会话行。撞上「主会话恰一」「聊天位不重名」的唯一索引时按唯一约束的错失败（调用方认它）。 */
  insertSession(ex: Executor, row: NewSession): Promise<SessionRow>;
  findSessionById(ex: Executor, id: string): Promise<SessionRow | undefined>;
  /** 一个工程的主会话（A-10：还没有时是 undefined）。 */
  findMainSession(ex: Executor, projectId: string): Promise<SessionRow | undefined>;
  /** 一个工程里用着这个名字、没收起的聊天位（A-11 查重用；A-76：收起之后名字可以再用）。 */
  findChatByName(ex: Executor, projectId: string, name: string): Promise<SessionRow | undefined>;
  /**
   * 一个工程里没收起的会话，主会话置顶，其余按创建时间升序（设计 04「页面」的清单次序）。
   * 已收起的不列（2026-12-01 T-0065，规格 A-76）；按编号读走 findSessionById，收起的照旧读得到。
   */
  listSessionsOfProject(ex: Executor, projectId: string): Promise<SessionRow[]>;
  /**
   * 一个工程里状态在这几样里、没收起的聊天位：配额数的是在跑的位（A-24）；总览的在跑聊天位数同这个口径
   * （A-76：只数没收起的。收起的会话都停着，配额的数不受影响）。
   */
  countChatsInStatuses(ex: Executor, projectId: string, statuses: string[]): Promise<number>;
  /** 启动对账用：状态还在 starting/running 的会话（规格 A-65）。 */
  listSessionsInStatuses(ex: Executor, statuses: string[]): Promise<SessionRow[]>;
  /**
   * 启动对账用（规格 A-78）：沙盒已废弃、会话还没收起的那些会话行——A-77 之前废弃的沙盒留下的。
   * 只读库；对账把它们补记成收起，不发事件。
   */
  listUnarchivedOfDiscardedSandboxes(ex: Executor): Promise<SessionRow[]>;
  /** 改会话行的状态、工作态、助手、退出原因、收起时刻等。 */
  updateSession(ex: Executor, id: string, patch: SessionPatch): Promise<void>;

  /** 追加一条轨迹：序号在同一 UPDATE 里原子地 +1 并取回（A-33 连续性靠它加联合主键保住）。 */
  appendEntry(
    tx: Tx,
    sessionId: string,
    entry: Omit<NewEntry, "seq" | "sessionId">,
  ): Promise<EntryRow>;
  /** 把一条用户消息标成已投递（A-13 的队列投完一条标一条）。 */
  markEntryDelivered(ex: Executor, sessionId: string, seq: number): Promise<void>;
  /** 三种取法（规格 A-36）：after 之后（升序）、before 之前（降序）、最新的若干条（降序）。 */
  entriesAfter(ex: Executor, sessionId: string, after: number, limit: number): Promise<EntryRow[]>;
  entriesBefore(
    ex: Executor,
    sessionId: string,
    before: number,
    limit: number,
  ): Promise<EntryRow[]>;
  entriesLatest(ex: Executor, sessionId: string, limit: number): Promise<EntryRow[]>;
  /** 启动对账用：一个会话里没送达的用户条目（规格 A-66）。 */
  undeliveredUserEntries(ex: Executor, sessionId: string): Promise<EntryRow[]>;

  /**
   * 队列的只读快照要的三样（2026-11-29 第 5 片加盖，规格 Q-51；设计 05 第 6 条）。
   * 最后一条真人发的消息：kind 是 user 且 senderId 非空（冲突派单的指令也是 user 条目，但不是人发的）。
   */
  lastHumanEntry(ex: Executor, sessionId: string): Promise<EntryRow | undefined>;
  /** 最后一条代理条目（assistant、thinking、tool_call、tool_result）的序号，没有是 0。系统条目不算代理的。 */
  lastAgentEntrySeq(ex: Executor, sessionId: string): Promise<number>;
  /** 一个会话最大的回执序号，没有是 0。 */
  lastReceiptSeqOfSession(ex: Executor, sessionId: string): Promise<number>;

  /** 铸凭据、按散列查会话（回执入口）、进程结束删行（A-25：随进程结束作废）。 */
  insertCredential(ex: Executor, row: typeof sessionCredentials.$inferInsert): Promise<void>;
  findSessionIdByTokenHash(ex: Executor, tokenHash: string): Promise<string | undefined>;
  deleteCredentialsOfSession(ex: Executor, sessionId: string): Promise<void>;

  insertAttachment(ex: Executor, row: NewAttachment): Promise<AttachmentRow>;
  /** 这批编号里属于这个工程的附件，按编号升序（A-42：编号要存在且属于这个工程）。 */
  findAttachmentsOfProject(
    ex: Executor,
    projectId: string,
    ids: string[],
  ): Promise<AttachmentRow[]>;
  /** 自净用：早于某个时刻的全部附件（规格 A-43）。 */
  attachmentsOlderThan(ex: Executor, cutoff: Date): Promise<AttachmentRow[]>;
  deleteAttachment(ex: Executor, id: string): Promise<void>;

  /** 落回执，seq 由 bigserial 给（A-62）；同一个事务里还发事件（调用方）。 */
  insertReceipt(tx: Tx, row: NewReceipt): Promise<ReceiptRow>;
  /**
   * 读回执的一页：seq 大于 after、升序、至多 limit 条（A-63）。可见性调用方逐条过，不进 SQL。
   * filters.sessionId（2026-11-29 第 5 片加盖）：只读一个会话的，队列的回执游标用；不传就是原行为。
   */
  receiptsAfter(
    ex: Executor,
    after: number,
    limit: number,
    filters: { audience?: string; projectId?: string; sessionId?: string },
  ): Promise<ReceiptRow[]>;
}

export function createSessionsRepo(): SessionsRepo {
  return {
    ...createSandboxRepo(),
    ...createAssistantRepo(),
    // ---- 会话与轨迹（0004）----
    async insertSession(ex, row) {
      const rows = await ex.insert(sessions).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("会话写进去了却读不回来");
      return inserted;
    },
    async findSessionById(ex, id) {
      const rows = await ex.select().from(sessions).where(eq(sessions.id, id));
      return rows[0];
    },
    async findMainSession(ex, projectId) {
      const rows = await ex
        .select()
        .from(sessions)
        .where(and(eq(sessions.projectId, projectId), eq(sessions.kind, "main")));
      return rows[0];
    },
    async findChatByName(ex, projectId, name) {
      // 只认没收起的：收起之后名字可以再用（A-76），和唯一索引的条件（kind = 'chat' and archived_at is null）同一个口径。
      const rows = await ex
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.projectId, projectId),
            eq(sessions.kind, "chat"),
            eq(sessions.name, name),
            isNull(sessions.archivedAt),
          ),
        );
      return rows[0];
    },
    async listSessionsOfProject(ex, projectId) {
      return (
        ex
          .select()
          .from(sessions)
          .where(and(eq(sessions.projectId, projectId), isNull(sessions.archivedAt)))
          // 主会话置顶：kind='main' 的排最前；其余按创建时间升序、同刻按序号（编号）定先后。
          .orderBy(
            sql`case when ${sessions.kind} = 'main' then 0 else 1 end`,
            asc(sessions.createdAt),
            asc(sessions.id),
          )
      );
    },
    async countChatsInStatuses(ex, projectId, statuses) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(sessions)
        .where(
          and(
            eq(sessions.projectId, projectId),
            eq(sessions.kind, "chat"),
            inArray(sessions.status, statuses),
            isNull(sessions.archivedAt),
          ),
        );
      return rows[0]?.count ?? 0;
    },
    async listSessionsInStatuses(ex, statuses) {
      return ex.select().from(sessions).where(inArray(sessions.status, statuses));
    },
    async listUnarchivedOfDiscardedSandboxes(ex) {
      // 只认沙盒会话（sandbox_id 非空的行）：联表按它走 sessions_sandbox_id_unique 这个索引。
      return ex
        .select({ session: sessions })
        .from(sessions)
        .innerJoin(sandboxes, eq(sessions.sandboxId, sandboxes.id))
        .where(and(isNotNull(sandboxes.discardedAt), isNull(sessions.archivedAt)))
        .orderBy(asc(sessions.id))
        .then((rows) => rows.map((row) => row.session));
    },
    async updateSession(ex, id, patch) {
      if (Object.keys(patch).length === 0) return;
      await ex.update(sessions).set(patch).where(eq(sessions.id, id));
    },

    async appendEntry(tx, sessionId, entry) {
      // 序号在会话内连续递增（A-33）：UPDATE 拿行锁、原子加一、取回新值，两个并发消息也不会拿同一个号。
      const updated = await tx
        .update(sessions)
        .set({ lastSeq: sql`${sessions.lastSeq} + 1`, lastActivityAt: entry.at })
        .where(eq(sessions.id, sessionId))
        .returning();
      const seq = updated[0]?.lastSeq;
      if (seq === undefined) throw new Error(`会话 ${sessionId} 不存在，轨迹写不进去`);
      const row: typeof sessionEntries.$inferInsert = { ...entry, seq, sessionId };
      const rows = await tx.insert(sessionEntries).values([row]).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("条目写进去了却读不回来");
      return inserted;
    },
    async markEntryDelivered(ex, sessionId, seq) {
      await ex
        .update(sessionEntries)
        .set({ delivered: true })
        .where(and(eq(sessionEntries.sessionId, sessionId), eq(sessionEntries.seq, seq)));
    },
    async entriesAfter(ex, sessionId, after, limit) {
      // after 给 0（或没给）就是从头取：gt(…, 0) 恒真，直接不加条件。
      const condition =
        after > 0
          ? and(eq(sessionEntries.sessionId, sessionId), gt(sessionEntries.seq, after))
          : eq(sessionEntries.sessionId, sessionId);
      return ex
        .select()
        .from(sessionEntries)
        .where(condition)
        .orderBy(asc(sessionEntries.seq))
        .limit(limit);
    },
    async entriesBefore(ex, sessionId, before, limit) {
      return ex
        .select()
        .from(sessionEntries)
        .where(and(eq(sessionEntries.sessionId, sessionId), lt(sessionEntries.seq, before)))
        .orderBy(desc(sessionEntries.seq))
        .limit(limit);
    },
    async entriesLatest(ex, sessionId, limit) {
      return ex
        .select()
        .from(sessionEntries)
        .where(eq(sessionEntries.sessionId, sessionId))
        .orderBy(desc(sessionEntries.seq))
        .limit(limit);
    },
    async undeliveredUserEntries(ex, sessionId) {
      return ex
        .select()
        .from(sessionEntries)
        .where(
          and(
            eq(sessionEntries.sessionId, sessionId),
            eq(sessionEntries.delivered, false),
            // 只找用户条目（kind='user'）：代理自己的条目没有投递一说。
            eq(sessionEntries.kind, "user"),
          ),
        )
        .orderBy(asc(sessionEntries.seq));
    },

    // ---- 队列的只读快照（2026-11-29 第 5 片加盖，规格 Q-51）：只读库，不跑 git。 ----
    async lastHumanEntry(ex, sessionId) {
      const rows = await ex
        .select()
        .from(sessionEntries)
        .where(
          and(
            eq(sessionEntries.sessionId, sessionId),
            eq(sessionEntries.kind, "user"),
            isNotNull(sessionEntries.senderId),
          ),
        )
        .orderBy(desc(sessionEntries.seq))
        .limit(1);
      return rows[0];
    },
    async lastAgentEntrySeq(ex, sessionId) {
      const rows = await ex
        .select({ seq: sql<number>`coalesce(max(${sessionEntries.seq}), 0)::int` })
        .from(sessionEntries)
        .where(
          and(
            eq(sessionEntries.sessionId, sessionId),
            inArray(sessionEntries.kind, ["assistant", "thinking", "tool_call", "tool_result"]),
          ),
        );
      return rows[0]?.seq ?? 0;
    },
    async lastReceiptSeqOfSession(ex, sessionId) {
      const rows = await ex
        .select({ seq: receipts.seq })
        .from(receipts)
        .where(eq(receipts.sessionId, sessionId))
        .orderBy(desc(receipts.seq))
        .limit(1);
      return rows[0]?.seq ?? 0;
    },

    async insertCredential(tx, row) {
      await tx.insert(sessionCredentials).values(row);
    },
    async findSessionIdByTokenHash(ex, tokenHash) {
      const rows = await ex
        .select({ sessionId: sessionCredentials.sessionId })
        .from(sessionCredentials)
        .where(eq(sessionCredentials.tokenHash, tokenHash));
      return rows[0]?.sessionId;
    },
    async deleteCredentialsOfSession(ex, sessionId) {
      await ex.delete(sessionCredentials).where(eq(sessionCredentials.sessionId, sessionId));
    },

    async insertAttachment(ex, row) {
      const rows = await ex.insert(sessionAttachments).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("附件元数据写进去了却读不回来");
      return inserted;
    },
    async findAttachmentsOfProject(ex, projectId, ids) {
      if (ids.length === 0) return [];
      const rows = await ex
        .select()
        .from(sessionAttachments)
        .where(
          and(eq(sessionAttachments.projectId, projectId), inArray(sessionAttachments.id, ids)),
        );
      // 按请求给的次序回（map+filter 保序）：调用方按它拼附件行。
      const byId = new Map(rows.map((row) => [row.id, row]));
      return ids.map((id) => byId.get(id)).filter((row) => row !== undefined);
    },
    async attachmentsOlderThan(ex, cutoff) {
      return ex.select().from(sessionAttachments).where(lt(sessionAttachments.createdAt, cutoff));
    },
    async deleteAttachment(ex, id) {
      await ex.delete(sessionAttachments).where(eq(sessionAttachments.id, id));
    },

    async insertReceipt(tx, row) {
      const rows = await tx.insert(receipts).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("回执写进去了却读不回来");
      return inserted;
    },
    async receiptsAfter(ex, after, limit, filters) {
      const conditions: SQL[] = [gt(receipts.seq, after)];
      if (filters.audience !== undefined) conditions.push(eq(receipts.audience, filters.audience));
      if (filters.projectId !== undefined)
        conditions.push(eq(receipts.projectId, filters.projectId));
      if (filters.sessionId !== undefined)
        conditions.push(eq(receipts.sessionId, filters.sessionId));
      return ex
        .select()
        .from(receipts)
        .where(and(...conditions))
        .orderBy(asc(receipts.seq))
        .limit(limit);
    },
  };
}
