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

/**
 * 本模块唯一写 SQL 的地方（铁律 4）。接口形状是为了换假的测用例、写入后故意抛错验回滚（A-69）；
 * 每个方法都收一个执行者：连接池，或调用方打开的事务。面按迁移拆（0004 会话五张表、0005 沙盒）：
 * 设计 04 本想把沙盒面拆进单独文件，架构闸只认 repo.ts/schema.ts 的字面，照它的预案并回（T-0029）。
 */

export type SessionRow = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type EntryRow = typeof sessionEntries.$inferSelect;
export type NewEntry = typeof sessionEntries.$inferInsert;
export type AttachmentRow = typeof sessionAttachments.$inferSelect;
export type NewAttachment = typeof sessionAttachments.$inferInsert;
export type ReceiptRow = typeof receipts.$inferSelect;
export type NewReceipt = typeof receipts.$inferInsert;
export type SandboxRow = typeof sandboxes.$inferSelect;
export type NewSandbox = typeof sandboxes.$inferInsert;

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
}

/** 沙盒的记账字段（ahead、behind、dirty、state 不在库：清单按 A-48 现算）。 */
export interface SandboxPatch {
  mergeCommit?: string | null;
  mergedAt?: Date | null;
  discardedAt?: Date | null;
  lastConflictAt?: Date | null;
}

export interface SessionsRepo {
  /** 建会话行。撞上「主会话恰一」「聊天位不重名」的唯一索引时按唯一约束的错失败（调用方认它）。 */
  insertSession(ex: Executor, row: NewSession): Promise<SessionRow>;
  findSessionById(ex: Executor, id: string): Promise<SessionRow | undefined>;
  /** 一个工程的主会话（A-10：还没有时是 undefined）。 */
  findMainSession(ex: Executor, projectId: string): Promise<SessionRow | undefined>;
  /** 一个工程的同名聊天位（A-11 查重用）。 */
  findChatByName(ex: Executor, projectId: string, name: string): Promise<SessionRow | undefined>;
  /** 一个工程的全部会话，主会话置顶，其余按创建时间升序（设计 04「页面」的清单次序）。 */
  listSessionsOfProject(ex: Executor, projectId: string): Promise<SessionRow[]>;
  /** 一个工程里状态在这几样里的聊天位：配额数的是在跑的位（A-24）。 */
  countChatsInStatuses(ex: Executor, projectId: string, statuses: string[]): Promise<number>;
  /** 启动对账用：状态还在 starting/running 的会话（规格 A-65）。 */
  listSessionsInStatuses(ex: Executor, statuses: string[]): Promise<SessionRow[]>;
  /** 改会话行的状态、工作态、助手、退出原因等。 */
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
  /** 读回执的一页：seq 大于 after、升序、至多 limit 条（A-63）。可见性调用方逐条过，不进 SQL。 */
  receiptsAfter(
    ex: Executor,
    after: number,
    limit: number,
    filters: { audience?: string; projectId?: string },
  ): Promise<ReceiptRow[]>;

  // ---- 沙盒面（迁移 0005，A-44…A-48、A-56…A-59）。insertSandbox 撞「在役不重名」按唯一约束的错失败
  // （调用方认它）；findActiveByTask 分幂等回 200 与已合入占名 409（A-46）；清单回没废弃的（A-47）；
  // countRunningSandboxes 数在役 = 没合入没废弃（A-45）；updateSandbox 改记账四字段；清残按工程
  // 枚举（A-59）；countActive 总览与配额同口径，冲突数是库内近似（撞过冲突未收场，设计 04 裁决 5）。
  insertSandbox(ex: Executor, row: NewSandbox): Promise<SandboxRow>;
  findSandboxById(ex: Executor, id: string): Promise<SandboxRow | undefined>;
  findActiveByTask(ex: Executor, projectId: string, task: string): Promise<SandboxRow | undefined>;
  listActiveOfProject(ex: Executor, projectId: string): Promise<SandboxRow[]>;
  countRunningSandboxes(ex: Executor, projectId: string): Promise<number>;
  updateSandbox(ex: Executor, id: string, patch: SandboxPatch): Promise<void>;
  listProjectsWithSandboxes(ex: Executor): Promise<string[]>;
  countActiveSandboxes(ex: Executor, projectId: string): Promise<number>;
  countSandboxesWithConflictMark(ex: Executor, projectId: string): Promise<number>;
}

export function createSessionsRepo(): SessionsRepo {
  return {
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
      const rows = await ex
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.projectId, projectId),
            eq(sessions.kind, "chat"),
            eq(sessions.name, name),
          ),
        );
      return rows[0];
    },
    async listSessionsOfProject(ex, projectId) {
      return (
        ex
          .select()
          .from(sessions)
          .where(eq(sessions.projectId, projectId))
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
          ),
        );
      return rows[0]?.count ?? 0;
    },
    async listSessionsInStatuses(ex, statuses) {
      return ex.select().from(sessions).where(inArray(sessions.status, statuses));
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
      return ex
        .select()
        .from(receipts)
        .where(and(...conditions))
        .orderBy(asc(receipts.seq))
        .limit(limit);
    },

    // ---- 沙盒（0005）----
    async insertSandbox(ex, row) {
      const rows = await ex.insert(sandboxes).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("沙盒写进去了却读不回来");
      return inserted;
    },
    async findSandboxById(ex, id) {
      const rows = await ex.select().from(sandboxes).where(eq(sandboxes.id, id));
      return rows[0];
    },
    async findActiveByTask(ex, projectId, task) {
      const rows = await ex
        .select()
        .from(sandboxes)
        .where(
          and(
            eq(sandboxes.projectId, projectId),
            eq(sandboxes.task, task),
            isNull(sandboxes.discardedAt),
          ),
        );
      return rows[0];
    },
    async listActiveOfProject(ex, projectId) {
      return ex
        .select()
        .from(sandboxes)
        .where(and(eq(sandboxes.projectId, projectId), isNull(sandboxes.discardedAt)))
        .orderBy(asc(sandboxes.createdAt), asc(sandboxes.id));
    },
    async countRunningSandboxes(ex, projectId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(sandboxes)
        .where(
          and(
            eq(sandboxes.projectId, projectId),
            isNull(sandboxes.discardedAt),
            isNull(sandboxes.mergedAt),
          ),
        );
      return rows[0]?.count ?? 0;
    },
    async updateSandbox(ex, id, patch) {
      if (Object.keys(patch).length === 0) return;
      await ex.update(sandboxes).set(patch).where(eq(sandboxes.id, id));
    },
    async listProjectsWithSandboxes(ex) {
      const rows = await ex
        .selectDistinct({ projectId: sandboxes.projectId })
        .from(sandboxes)
        .orderBy(asc(sandboxes.projectId));
      return rows.map((row) => row.projectId);
    },
    // 在役（A-45 配额、A-08 总览同一口径）：一个实现两个名字。
    countActiveSandboxes(ex, projectId) {
      return this.countRunningSandboxes(ex, projectId);
    },
    async countSandboxesWithConflictMark(ex, projectId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(sandboxes)
        .where(
          and(
            eq(sandboxes.projectId, projectId),
            isNotNull(sandboxes.lastConflictAt),
            isNull(sandboxes.discardedAt),
            isNull(sandboxes.mergedAt),
          ),
        );
      return rows[0]?.count ?? 0;
    },
  };
}
