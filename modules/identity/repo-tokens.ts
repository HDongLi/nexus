import type { Executor } from "@nexus/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { identityAccessTokens, identityUsers } from "./schema.ts";

/**
 * 仓储里访问令牌的那一半（和 repo.ts 合起来才是本模块唯一写 SQL 的地方，铁律 4；
 * 拆开是因为 repo.ts 已贴着 400 行的上限，发布模块的 repo-releases.ts 是先例）。
 * 方法收一个执行者：连接池，或调用方打开的事务。这里不回头 import repo.ts（模块依赖必须无环）。
 */

export type AccessTokenRecord = typeof identityAccessTokens.$inferSelect;
export type NewAccessToken = typeof identityAccessTokens.$inferInsert;

/** 按散列找到的令牌，连同它的账号（认证要人和组，设计 07「访问令牌的用例」）。 */
export interface FoundAccessToken {
  token: AccessTokenRecord;
  user: typeof identityUsers.$inferSelect;
}

export interface AccessTokenRepo {
  insert(ex: Executor, row: NewAccessToken): Promise<AccessTokenRecord>;
  /** 这个人的全部令牌，新的在前：创建时间降序，同一时刻的按编号降序（规格 GA-30）。 */
  listForUser(ex: Executor, userId: string): Promise<AccessTokenRecord[]>;
  /** 按散列找，联账号表；账号停用的不算找到（规格 GA-10）。 */
  findByHash(ex: Executor, tokenHash: string): Promise<FoundAccessToken | undefined>;
  /** 把上次使用的时间记成 at（规格 GA-32）。 */
  touch(ex: Executor, id: string, at: Date): Promise<void>;
  /** 删掉这个人自己的那一条；不是他的、或不存在，什么都不动，回 undefined（规格 GA-31）。 */
  deleteOwn(ex: Executor, id: string, userId: string): Promise<AccessTokenRecord | undefined>;
  /** 删掉这个人的全部令牌，回删掉的行（发事件用）。 */
  deleteAllForUser(ex: Executor, userId: string): Promise<AccessTokenRecord[]>;
}

export const accessTokenRepo: AccessTokenRepo = {
  async insert(ex, row) {
    const rows = await ex.insert(identityAccessTokens).values(row).returning();
    const inserted = rows[0];
    if (!inserted) throw new Error("访问令牌写进去了却读不回来");
    return inserted;
  },
  async listForUser(ex, userId) {
    return ex
      .select()
      .from(identityAccessTokens)
      .where(eq(identityAccessTokens.userId, userId))
      .orderBy(desc(identityAccessTokens.createdAt), desc(identityAccessTokens.id));
  },
  async findByHash(ex, tokenHash) {
    // 联账号表取人：停用的账号的令牌不算找到，和会话的认证同一条（规格 G-15、GA-10）。
    const rows = await ex
      .select({ token: identityAccessTokens, user: identityUsers })
      .from(identityAccessTokens)
      .innerJoin(identityUsers, eq(identityAccessTokens.userId, identityUsers.id))
      .where(and(eq(identityAccessTokens.tokenHash, tokenHash), isNull(identityUsers.disabledAt)));
    return rows[0];
  },
  async touch(ex, id, at) {
    await ex
      .update(identityAccessTokens)
      .set({ lastUsedAt: at })
      .where(eq(identityAccessTokens.id, id));
  },
  // 行数用 returning 数出来，不读驱动给的 rowCount：两种驱动对这个字段的说法不一样（同 repo.ts 的会话）。
  // delete 后面的 returning 不传字段、整行要回来：在两种驱动的并集上，带参数的那个重载在类型上看不见。
  async deleteOwn(ex, id, userId) {
    const rows = await ex
      .delete(identityAccessTokens)
      .where(and(eq(identityAccessTokens.id, id), eq(identityAccessTokens.userId, userId)))
      .returning();
    return rows[0];
  },
  async deleteAllForUser(ex, userId) {
    return ex
      .delete(identityAccessTokens)
      .where(eq(identityAccessTokens.userId, userId))
      .returning();
  },
};
