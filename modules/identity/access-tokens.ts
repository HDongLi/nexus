import type { Tx } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { TOKEN_CREATED, TOKEN_REVOKED } from "./events.ts";
import { normalizeTokenName, tokenNameAccepted } from "./names.ts";
import type { AccessTokenRecord } from "./repo-tokens.ts";
import type {
  AccessTokenView,
  AuthenticatedAccessToken,
  CreateAccessTokenInput,
  CreateAccessTokenResult,
  IdentityContext,
  RevokeAccessTokenInput,
  RevokeAccessTokenResult,
} from "./shared.ts";
import { toUser } from "./shared.ts";
import { hashToken, newAccessTokenSecret } from "./tokens.ts";

/**
 * 访问令牌的四个用例（设计 07「访问令牌的用例」，规格 GA-28 到 GA-32，2026-12-02）：建、列、吊销、认证。
 * 令牌是每人自己管的：管理员在这里也是普通人，三条路由都只认调用者自己的编号（规格 GA-25）。
 * 认证那一个是给应用层的 Git 闸调的：它交来 `Authorization` 头里的原文，换回「这个人、他的组、是哪个令牌」。
 */

/** 记录怎么回给调用方：恰好四个键（规格 GA-29），时间转成带时区的 ISO 8601。里面没有散列。 */
export function toAccessToken(record: AccessTokenRecord): AccessTokenView {
  return {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt.toISOString(),
    lastUsedAt: record.lastUsedAt === null ? null : record.lastUsedAt.toISOString(),
  };
}

/**
 * 建令牌（规格 GA-28）。原文在这里生成、只在返回值里出现一次；库里只存它的散列。
 * 插行和发 `identity.token.created` 在同一个事务里（规格 GA-23）。
 */
export async function createAccessToken(
  ctx: IdentityContext,
  input: CreateAccessTokenInput,
): Promise<CreateAccessTokenResult> {
  const { deps } = ctx;
  // 路由那一层已经卡过一遍；用例再查一遍：不走路由的调用也不许存进不合规的名字。
  if (!tokenNameAccepted(input.name)) return { kind: "invalid_name" };
  const secret = newAccessTokenSecret();
  const tokenHash = await hashToken(secret);
  const record = await deps.db.transaction(async (tx) => {
    const row = await deps.repo.accessTokens.insert(tx, {
      id: randomUUID(),
      userId: input.userId,
      name: normalizeTokenName(input.name),
      tokenHash,
      createdAt: ctx.now(),
      lastUsedAt: null,
    });
    await ctx.emit(
      tx,
      TOKEN_CREATED,
      row.id,
      { userId: input.userId, actorId: input.userId, name: row.name },
      input.traceId,
    );
    return row;
  });
  return { kind: "ok", accessToken: toAccessToken(record), secret };
}

/** 清单（规格 GA-30）：只读库，只回这个人的，新的在前。 */
export async function listAccessTokens(
  ctx: IdentityContext,
  userId: string,
): Promise<AccessTokenView[]> {
  const rows = await ctx.deps.repo.accessTokens.listForUser(ctx.deps.db, userId);
  return rows.map(toAccessToken);
}

/**
 * 吊销自己的令牌（规格 GA-31）：删行就是吊销，不留标记；删到行就发 `identity.token.revoked`（同一个事务）。
 * 没删到（不存在、不是自己的）回 not_found，别人的令牌不动。删掉的行不再存在，下一次 Git 请求就 401（规格 GA-10）。
 */
export async function revokeAccessToken(
  ctx: IdentityContext,
  input: RevokeAccessTokenInput,
): Promise<RevokeAccessTokenResult> {
  const outcome = await ctx.deps.db.transaction(async (tx): Promise<RevokeAccessTokenResult> => {
    const removed = await ctx.deps.repo.accessTokens.deleteOwn(tx, input.tokenId, input.userId);
    if (removed === undefined) return { kind: "not_found" };
    await ctx.emit(
      tx,
      TOKEN_REVOKED,
      removed.id,
      { userId: removed.userId, actorId: input.userId, name: removed.name },
      input.traceId,
    );
    return { kind: "ok" };
  });
  return outcome;
}

/**
 * 认证（规格 GA-10、GA-32）：Git 闸用。原文换人和组、令牌编号；找到就把上次使用的时间记成此刻——
 * 随后的传输成不成功都算用过。账号停用的令牌仓储不算找到（再启用也不恢复，编排者裁决 2）。不写事件。
 */
export async function authenticateAccessToken(
  ctx: IdentityContext,
  secret: string,
): Promise<AuthenticatedAccessToken | undefined> {
  const { deps } = ctx;
  const found = await deps.repo.accessTokens.findByHash(deps.db, await hashToken(secret));
  if (found === undefined) return undefined;
  await deps.repo.accessTokens.touch(deps.db, found.token.id, ctx.now());
  // 组在认证这一个口子取一次（规格 G-34），放进请求上下文给工程模块判可见性。
  const groupIds = await deps.repo.groups.groupIdsForUser(deps.db, found.user.id);
  return { user: toUser(found.user), groupIds, tokenId: found.token.id };
}

/**
 * 删光一个账号的全部令牌，每个令牌一条 `identity.token.revoked`（编排者裁决 2、3）。
 * 给管理员重置口令和停用账号在它们自己的事务里调：actorId 是管理员。回删掉了几条。
 */
export async function revokeAllTokens(
  ctx: IdentityContext,
  tx: Tx,
  input: { userId: string; actorId: string; traceId: string | undefined },
): Promise<number> {
  const removed = await ctx.deps.repo.accessTokens.deleteAllForUser(tx, input.userId);
  for (const token of removed) {
    await ctx.emit(
      tx,
      TOKEN_REVOKED,
      token.id,
      { userId: token.userId, actorId: input.actorId, name: token.name },
      input.traceId,
    );
  }
  return removed.length;
}
