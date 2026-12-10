import type { Executor } from "@nexus/db";
import { asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { identityAccessTokens, identitySessions, identityUsers } from "./schema.ts";

/**
 * 跨面协同桥在身份模块内的窄 SQL 仓储（2026-12-10 T-0117，设计 2B §4.1、§4.2）。
 * 独立放在 repo-bridge.ts（符合架构闸 repo-* 命名规则），零触碰已达 383/400 行的 repo.ts。
 * 红线：出站名单快照查询绝不读取 password_hash 列。
 */

export type BridgeUserRow = typeof identityUsers.$inferSelect;
export type NewBridgeUserRow = typeof identityUsers.$inferInsert;
export type NewBridgeSessionRow = typeof identitySessions.$inferInsert;

export interface LocalRosterRow {
  username: string;
  displayName: string;
  disabledAt: Date | null;
}

export interface SyncedUserRow {
  id: string;
  username: string;
  sourceNode: string | null;
  syncedAt: Date | null;
  updatedAt: Date;
}

export interface CallerRosterFactsRow {
  id: string;
  username: string;
  displayName: string;
  disabledAt: Date | null;
}

export interface IdentityBridgeRepo {
  /** Prod 启动对账快照：仅投影 username / display_name / disabled_at，严禁读取 password_hash。 */
  listLocalRoster(ex: Executor): Promise<LocalRosterRow[]>;
  /** Dev 已同步跨面用户清单（source_node IS NOT NULL），按用户名升序。 */
  listSyncedUsers(ex: Executor): Promise<SyncedUserRow[]>;
  /** 按 userId 读取最小公开名册事实（不含 password_hash）。 */
  findCallerRosterFacts(ex: Executor, userId: string): Promise<CallerRosterFactsRow | undefined>;
  findByUsernameLower(ex: Executor, usernameLower: string): Promise<BridgeUserRow | undefined>;
  findById(ex: Executor, userId: string): Promise<BridgeUserRow | undefined>;
  insertUser(ex: Executor, row: NewBridgeUserRow): Promise<BridgeUserRow>;
  updateSyncedUser(
    ex: Executor,
    userId: string,
    patch: { displayName: string; disabledAt: Date | null; syncedAt: Date; updatedAt: Date },
  ): Promise<void>;
  /** 停用同步联动：同事务删除该用户在 Dev 的全部会话与全部 Git 访问令牌。 */
  revokeSessionsAndTokens(
    ex: Executor,
    userId: string,
  ): Promise<{ sessionsDeleted: number; tokensDeleted: number }>;
  deleteExpiredSessions(ex: Executor, now: Date): Promise<void>;
  insertBridgeSession(ex: Executor, row: NewBridgeSessionRow): Promise<void>;
}

export function createIdentityBridgeRepo(): IdentityBridgeRepo {
  return {
    async listLocalRoster(ex) {
      return ex
        .select({
          username: identityUsers.username,
          displayName: identityUsers.displayName,
          disabledAt: identityUsers.disabledAt,
        })
        .from(identityUsers)
        .orderBy(asc(identityUsers.username));
    },
    async listSyncedUsers(ex) {
      return ex
        .select({
          id: identityUsers.id,
          username: identityUsers.username,
          sourceNode: identityUsers.sourceNode,
          syncedAt: identityUsers.syncedAt,
          updatedAt: identityUsers.updatedAt,
        })
        .from(identityUsers)
        .where(isNotNull(identityUsers.sourceNode))
        .orderBy(asc(identityUsers.username));
    },
    async findCallerRosterFacts(ex, userId) {
      const rows = await ex
        .select({
          id: identityUsers.id,
          username: identityUsers.username,
          displayName: identityUsers.displayName,
          disabledAt: identityUsers.disabledAt,
        })
        .from(identityUsers)
        .where(eq(identityUsers.id, userId));
      return rows[0];
    },
    async findByUsernameLower(ex, usernameLower) {
      const rows = await ex
        .select()
        .from(identityUsers)
        .where(sql`lower(${identityUsers.username}) = ${usernameLower}`);
      return rows[0];
    },
    async findById(ex, userId) {
      const rows = await ex.select().from(identityUsers).where(eq(identityUsers.id, userId));
      return rows[0];
    },
    async insertUser(ex, row) {
      const rows = await ex.insert(identityUsers).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("跨面同步用户写入后未能读回");
      return inserted;
    },
    async updateSyncedUser(ex, userId, patch) {
      await ex
        .update(identityUsers)
        .set({
          displayName: patch.displayName,
          disabledAt: patch.disabledAt,
          syncedAt: patch.syncedAt,
          updatedAt: patch.updatedAt,
        })
        .where(eq(identityUsers.id, userId));
    },
    async revokeSessionsAndTokens(ex, userId) {
      const deletedSessions = await ex
        .delete(identitySessions)
        .where(eq(identitySessions.userId, userId))
        .returning();
      const deletedTokens = await ex
        .delete(identityAccessTokens)
        .where(eq(identityAccessTokens.userId, userId))
        .returning();
      return {
        sessionsDeleted: deletedSessions.length,
        tokensDeleted: deletedTokens.length,
      };
    },
    async deleteExpiredSessions(ex, now) {
      await ex.delete(identitySessions).where(lte(identitySessions.expiresAt, now));
    },
    async insertBridgeSession(ex, row) {
      await ex.insert(identitySessions).values(row);
    },
  };
}
