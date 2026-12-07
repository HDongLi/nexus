import type { Executor } from "@nexus/db";
import { and, asc, desc, eq, gt, inArray, lte } from "drizzle-orm";
import {
  identityGroupMembers,
  identityOidcLinks,
  identityOidcStates,
  identityUsers,
} from "./schema.ts";

/**
 * 仓储里 OIDC 与安全并号的那一半（与 repo.ts、repo-tokens.ts 合为本模块唯一写 SQL 的地方，铁律 4，2026-12-06）。
 * 文件名遵循 repo-<面>.ts 规则，匹配 dependency-cruiser 的 sql-only-in-repo-and-schema 检查。
 */

export type OidcLinkRecord = typeof identityOidcLinks.$inferSelect;
export type NewOidcLink = typeof identityOidcLinks.$inferInsert;
export type OidcStateRecord = typeof identityOidcStates.$inferSelect;
export type NewOidcState = typeof identityOidcStates.$inferInsert;

export interface OidcLinkWithUser {
  link: OidcLinkRecord;
  user: typeof identityUsers.$inferSelect;
}

export interface OidcRepo {
  /**
   * 写入新的状态票（PA-14）：先清理已过期行，再写入新行；若存活行仍超过 maxStates，
   * 仅按 expires_at 升序驱逐超出上限的最旧若干条，绝不全表清空。
   */
  saveState(ex: Executor, row: NewOidcState, now: Date, maxStates: number): Promise<void>;
  /** 单条原子 DELETE ... WHERE state_hash = $1 AND expires_at > $2 RETURNING * 核销状态票（PA-15）。 */
  consumeState(ex: Executor, stateHash: string, now: Date): Promise<OidcStateRecord | undefined>;
  /** 回调携带 IdP error 时顺手清理对应状态票（最佳努力，防重用）。 */
  deleteState(ex: Executor, stateHash: string): Promise<void>;

  findLinkByIssuerSubject(
    ex: Executor,
    issuer: string,
    subject: string,
  ): Promise<OidcLinkRecord | undefined>;
  findLinkByUserAndIssuer(
    ex: Executor,
    userId: string,
    issuer: string,
  ): Promise<OidcLinkRecord | undefined>;
  findLinksByUserId(ex: Executor, userId: string): Promise<OidcLinkRecord[]>;
  insertLink(ex: Executor, row: NewOidcLink): Promise<OidcLinkRecord>;
  touchLink(
    ex: Executor,
    id: string,
    patch: { externalUsername: string; externalDisplayName: string; lastLoginAt: Date },
  ): Promise<void>;
  /** 将源账号名下的外部绑定迁移至目标账号（PA-21）。 */
  reassignLinks(ex: Executor, sourceUserId: string, targetUserId: string, at: Date): Promise<void>;
  /** 列出全部外部绑定及其本地账号行，按最近登录时间降序（PA-22）。 */
  listAllLinks(ex: Executor): Promise<OidcLinkWithUser[]>;
  /**
   * 将源账号所在用户组成员关系并入目标账号（ON CONFLICT DO NOTHING，PA-21），
   * 返回目标账号实际新增加入的组数量（movedGroupsCount）。
   */
  mergeGroupMembers(ex: Executor, sourceUserId: string, targetUserId: string): Promise<number>;
}

export const oidcRepo: OidcRepo = {
  async saveState(ex, row, now, maxStates) {
    // 先清理已过期行，避免过期票占满上限（PA-14）。
    await ex.delete(identityOidcStates).where(lte(identityOidcStates.expiresAt, now));
    await ex.insert(identityOidcStates).values(row);
    // 超出上限仅逐出最早过期的超出条数，绝不全表清空（BUG-2026-10-31-7 教训）。
    const live = await ex
      .select({ stateHash: identityOidcStates.stateHash })
      .from(identityOidcStates)
      .orderBy(asc(identityOidcStates.expiresAt), asc(identityOidcStates.createdAt));
    const overflow = live.length - maxStates;
    if (overflow > 0) {
      const victims = live.slice(0, overflow).map((item) => item.stateHash);
      await ex.delete(identityOidcStates).where(inArray(identityOidcStates.stateHash, victims));
    }
  },
  async consumeState(ex, stateHash, now) {
    const rows = await ex
      .delete(identityOidcStates)
      .where(
        and(eq(identityOidcStates.stateHash, stateHash), gt(identityOidcStates.expiresAt, now)),
      )
      .returning();
    return rows[0];
  },
  async deleteState(ex, stateHash) {
    await ex.delete(identityOidcStates).where(eq(identityOidcStates.stateHash, stateHash));
  },
  async findLinkByIssuerSubject(ex, issuer, subject) {
    const rows = await ex
      .select()
      .from(identityOidcLinks)
      .where(and(eq(identityOidcLinks.issuer, issuer), eq(identityOidcLinks.subject, subject)));
    return rows[0];
  },
  async findLinkByUserAndIssuer(ex, userId, issuer) {
    const rows = await ex
      .select()
      .from(identityOidcLinks)
      .where(and(eq(identityOidcLinks.userId, userId), eq(identityOidcLinks.issuer, issuer)));
    return rows[0];
  },
  async findLinksByUserId(ex, userId) {
    return ex
      .select()
      .from(identityOidcLinks)
      .where(eq(identityOidcLinks.userId, userId))
      .orderBy(asc(identityOidcLinks.createdAt), asc(identityOidcLinks.id));
  },
  async insertLink(ex, row) {
    const rows = await ex.insert(identityOidcLinks).values(row).returning();
    const inserted = rows[0];
    if (!inserted) throw new Error("外部身份绑定写进去了却读不回来");
    return inserted;
  },
  async touchLink(ex, id, patch) {
    await ex
      .update(identityOidcLinks)
      .set({
        externalUsername: patch.externalUsername,
        externalDisplayName: patch.externalDisplayName,
        lastLoginAt: patch.lastLoginAt,
        updatedAt: patch.lastLoginAt,
      })
      .where(eq(identityOidcLinks.id, id));
  },
  async reassignLinks(ex, sourceUserId, targetUserId, at) {
    await ex
      .update(identityOidcLinks)
      .set({ userId: targetUserId, updatedAt: at })
      .where(eq(identityOidcLinks.userId, sourceUserId));
  },
  async listAllLinks(ex) {
    return ex
      .select({ link: identityOidcLinks, user: identityUsers })
      .from(identityOidcLinks)
      .innerJoin(identityUsers, eq(identityOidcLinks.userId, identityUsers.id))
      .orderBy(desc(identityOidcLinks.lastLoginAt), desc(identityOidcLinks.id));
  },
  async mergeGroupMembers(ex, sourceUserId, targetUserId) {
    const sourceRows = await ex
      .select({ groupId: identityGroupMembers.groupId })
      .from(identityGroupMembers)
      .where(eq(identityGroupMembers.userId, sourceUserId));
    if (sourceRows.length === 0) return 0;
    const inserted = await ex
      .insert(identityGroupMembers)
      .values(sourceRows.map((row) => ({ groupId: row.groupId, userId: targetUserId })))
      .onConflictDoNothing()
      .returning();
    return inserted.length;
  },
};
