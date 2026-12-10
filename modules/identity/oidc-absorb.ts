import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { OIDC_ABSORBED } from "./oidc-events.ts";
import type { IdentityContext, RequestTrace } from "./shared.ts";

/**
 * 管理员显式安全并号用例（规格 PA-21，2026-12-06）。
 * 在单一数据库事务内执行全部护栏校验、外部身份迁移、用户组合并、源凭据吊销、删除源账号与审计事件。
 */

export type AbsorbAccountResult =
  | { kind: "ok"; targetUserId: string; movedGroupsCount: number }
  | { kind: "same_user" }
  | { kind: "self_change" }
  | { kind: "not_found" }
  | { kind: "source_invalid" }
  | { kind: "target_already_linked" }
  | { kind: "has_projects" };

export async function absorbOidcAccount(
  ctx: IdentityContext,
  input: RequestTrace & {
    operatorId: string;
    sourceUserId: string;
    targetUserId: string;
  },
): Promise<AbsorbAccountResult> {
  if (input.sourceUserId === input.targetUserId) {
    return { kind: "same_user" };
  }
  if (input.sourceUserId === input.operatorId) {
    return { kind: "self_change" };
  }
  const { deps } = ctx;
  const at = ctx.now();
  let rosterChanges:
    | Array<{ username: string; displayName: string; status: "active" | "disabled" }>
    | undefined;

  try {
    const outcome = await deps.db.transaction(async (tx): Promise<AbsorbAccountResult> => {
      const source = await deps.repo.users.findById(tx, input.sourceUserId);
      const target = await deps.repo.users.findById(tx, input.targetUserId);
      if (!source || !target) return { kind: "not_found" };

      // 护栏 3（PA-21）：源账号必须是无本地口令、非管理员且至少有一条 OIDC 绑定的纯 JIT 账号。
      const sourceLinks = await deps.repo.oidc.findLinksByUserId(tx, source.id);
      if (source.passwordHash !== null || source.isAdmin || sourceLinks.length === 0) {
        return { kind: "source_invalid" };
      }

      // 护栏 4（PA-21）：目标账号在同一 issuer 下不得已绑定其他 OIDC subject。
      const targetLinks = await deps.repo.oidc.findLinksByUserId(tx, target.id);
      const targetIssuers = new Set(targetLinks.map((link) => link.issuer));
      if (sourceLinks.some((link) => targetIssuers.has(link.issuer))) {
        return { kind: "target_already_linked" };
      }

      // 原子迁移外部绑定、合并用户组成员（ON CONFLICT DO NOTHING）、吊销源会话与访问令牌、删源账号。
      await deps.repo.oidc.reassignLinks(tx, source.id, target.id, at);
      const movedGroupsCount = await deps.repo.oidc.mergeGroupMembers(tx, source.id, target.id);
      await deps.repo.sessions.deleteAllForUser(tx, source.id);
      await deps.repo.accessTokens.deleteAllForUser(tx, source.id);
      await deps.repo.users.delete(tx, source.id);

      const primaryIssuer = sourceLinks[0]?.issuer ?? "";
      await ctx.emit(
        tx,
        OIDC_ABSORBED,
        target.username,
        {
          sourceUserId: source.id,
          sourceUsername: source.username,
          targetUserId: target.id,
          issuer: primaryIssuer,
          actorId: input.operatorId,
          movedGroupsCount,
        },
        input.traceId,
      );
      rosterChanges = [
        { username: source.username, displayName: source.displayName, status: "disabled" },
        {
          username: target.username,
          displayName: target.displayName,
          status: target.disabledAt === null ? "active" : "disabled",
        },
      ];
      return { kind: "ok", targetUserId: target.id, movedGroupsCount };
    });
    if (outcome.kind === "ok" && rosterChanges !== undefined) {
      await ctx.notifyRoster(rosterChanges);
    }
    return outcome;
  } catch (err) {
    // 源账号创建过工程时，projects.created_by_id ON DELETE RESTRICT 拒绝并整事务回滚（PA-21）。
    if (isForeignKeyViolation(err)) return { kind: "has_projects" };
    // 并发并号撞上 (user_id, issuer) 唯一索引时兜底翻译为冲突。
    if (isUniqueViolation(err)) return { kind: "target_already_linked" };
    throw err;
  }
}
