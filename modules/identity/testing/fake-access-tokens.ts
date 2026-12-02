import type { Executor } from "@nexus/db";
import type {
  AccessTokenRecord,
  AccessTokenRepo,
  FoundAccessToken,
  NewAccessToken,
} from "../repo-tokens.ts";
import type { UserRecord } from "../repo.ts";

/**
 * 访问令牌的内存替身（从 fake.ts 拆出来：那个文件贴着 400 行的上限，仓储那一半也是这么拆的）。
 * 语义照 repo-tokens.ts 的 SQL 写：清单新的在前；按散列找时账号停用的不算找到；删自己的只认自己的行。
 * 只有测试会 import。
 */

export interface TokenState {
  accessTokens: AccessTokenRecord[];
  users: UserRecord[];
}

export function fakeAccessTokenRepo(state: TokenState): AccessTokenRepo {
  return {
    async insert(_ex, row: NewAccessToken) {
      const stored = { ...row } as AccessTokenRecord;
      state.accessTokens.push(stored);
      return stored;
    },
    async listForUser(_ex: Executor, userId: string) {
      return state.accessTokens
        .filter((token) => token.userId === userId)
        .sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        )
        .map((token) => ({ ...token }));
    },
    async findByHash(_ex: Executor, tokenHash: string) {
      const token = state.accessTokens.find((row) => row.tokenHash === tokenHash);
      if (!token) return undefined;
      const user = state.users.find((row) => row.id === token.userId);
      // 联账号表：账号没了、停用了，都当没找到（规格 GA-10）。
      if (!user || user.disabledAt !== null) return undefined;
      const found: FoundAccessToken = { token: { ...token }, user: { ...user } };
      return found;
    },
    async touch(_ex: Executor, id: string, at: Date) {
      const token = state.accessTokens.find((row) => row.id === id);
      if (token) token.lastUsedAt = at;
    },
    async deleteOwn(_ex: Executor, id: string, userId: string) {
      const index = state.accessTokens.findIndex((row) => row.id === id && row.userId === userId);
      if (index < 0) return undefined;
      const [removed] = state.accessTokens.splice(index, 1);
      return removed;
    },
    async deleteAllForUser(_ex: Executor, userId: string) {
      const removed = state.accessTokens.filter((row) => row.userId === userId);
      state.accessTokens = state.accessTokens.filter((row) => row.userId !== userId);
      return removed;
    },
  };
}
