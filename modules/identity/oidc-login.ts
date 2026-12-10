import type { Tx } from "@nexus/db";
import { randomUUID } from "node:crypto";
import type { OidcRuntimeConfig, OidcUserInfo } from "./oidc-client.ts";
import { OIDC_AUTO_CLAIMED, OIDC_LOGIN_FAILED, OIDC_LOGIN_SUCCEEDED } from "./oidc-events.ts";
import { sanitizeOidcDisplayName, sanitizeOidcUsername, suffixedUsername } from "./oidc-helpers.ts";
import type { UserRecord } from "./repo.ts";
import type { IdentityContext, IdentityServiceDeps, RequestTrace } from "./shared.ts";
import { SESSION_TTL_MS } from "./tokens.ts";

/**
 * OIDC 回调成功拿到 userinfo 后的单一事务落库逻辑（规格 PA-18、PA-19、PA-25，2026-12-06）。
 * 从 oidc-service.ts 拆出以守住单文件 ≤ 400 行上限（铁律 8）。
 */

const MAX_USERNAME_SUFFIX_ATTEMPTS = 1000;

export async function finishOidcLogin(
  ctx: IdentityContext,
  input: {
    config: OidcRuntimeConfig;
    userinfo: OidcUserInfo;
    tokenHash: string;
    at: Date;
    trace: RequestTrace;
  },
): Promise<{ kind: "ok" } | { kind: "disabled" }> {
  const { deps } = ctx;
  const { config, userinfo, tokenHash, at, trace } = input;
  const externalUsername = (userinfo.preferredUsername ?? "").trim().slice(0, 128);
  const externalDisplayName = (userinfo.name ?? "").trim().slice(0, 128);
  let syncedAccount: { username: string; displayName: string } | undefined;

  const outcome = await deps.db.transaction(
    async (tx): Promise<{ kind: "ok" } | { kind: "disabled" }> => {
      const existingLink = await deps.repo.oidc.findLinkByIssuerSubject(
        tx,
        config.issuer,
        userinfo.sub,
      );
      let account: UserRecord;
      let provisioned = false;

      if (existingLink !== undefined) {
        const linkedUser = await deps.repo.users.findById(tx, existingLink.userId);
        if (linkedUser === undefined) throw new Error("外部身份绑定指向的账号不存在");
        if (linkedUser.disabledAt !== null) {
          await ctx.emit(
            tx,
            OIDC_LOGIN_FAILED,
            linkedUser.username,
            { ip: trace.ip, reason: "account_disabled" },
            trace.traceId,
          );
          return { kind: "disabled" };
        }
        await deps.repo.oidc.touchLink(tx, existingLink.id, {
          externalUsername,
          externalDisplayName,
          lastLoginAt: at,
        });
        account = linkedUser;
      } else {
        const candidate = sanitizeOidcUsername(userinfo);
        const occupant = await deps.repo.users.findByUsername(tx, candidate.toLowerCase());
        const canAutoClaim =
          occupant !== undefined &&
          config.autoClaimNonAdmin &&
          !occupant.isAdmin &&
          (await deps.repo.oidc.findLinkByUserAndIssuer(tx, occupant.id, config.issuer)) ===
            undefined;

        if (canAutoClaim && occupant !== undefined) {
          if (occupant.disabledAt !== null) {
            await ctx.emit(
              tx,
              OIDC_LOGIN_FAILED,
              occupant.username,
              { ip: trace.ip, reason: "account_disabled" },
              trace.traceId,
            );
            return { kind: "disabled" };
          }
          await deps.repo.oidc.insertLink(tx, {
            id: randomUUID(),
            userId: occupant.id,
            issuer: config.issuer,
            subject: userinfo.sub,
            externalUsername,
            externalDisplayName,
            lastLoginAt: at,
            createdAt: at,
            updatedAt: at,
          });
          await ctx.emit(
            tx,
            OIDC_AUTO_CLAIMED,
            occupant.username,
            { userId: occupant.id, issuer: config.issuer, ip: trace.ip },
            trace.traceId,
          );
          account = occupant;
        } else {
          const username =
            occupant === undefined ? candidate : await pickAvailableUsername(tx, deps, candidate);
          const displayName = sanitizeOidcDisplayName(userinfo, username);
          account = await deps.repo.users.insert(tx, {
            id: randomUUID(),
            username,
            displayName,
            passwordHash: null,
            isAdmin: false,
            disabledAt: null,
            passwordChangedAt: at,
            createdAt: at,
            updatedAt: at,
          });
          await deps.repo.oidc.insertLink(tx, {
            id: randomUUID(),
            userId: account.id,
            issuer: config.issuer,
            subject: userinfo.sub,
            externalUsername,
            externalDisplayName,
            lastLoginAt: at,
            createdAt: at,
            updatedAt: at,
          });
          provisioned = true;
        }
      }

      await deps.repo.sessions.deleteExpired(tx, at);
      await deps.repo.sessions.insert(tx, {
        id: randomUUID(),
        userId: account.id,
        tokenHash,
        authMethod: "oidc",
        createdAt: at,
        lastSeenAt: at,
        expiresAt: new Date(at.getTime() + SESSION_TTL_MS),
      });
      await ctx.emit(
        tx,
        OIDC_LOGIN_SUCCEEDED,
        account.username,
        { userId: account.id, issuer: config.issuer, ip: trace.ip, provisioned },
        trace.traceId,
      );
      syncedAccount = { username: account.username, displayName: account.displayName };
      return { kind: "ok" };
    },
  );
  if (outcome.kind === "ok" && syncedAccount !== undefined) {
    await ctx.notifyRoster([
      {
        username: syncedAccount.username,
        displayName: syncedAccount.displayName,
        status: "active",
      },
    ]);
  }
  return outcome;
}

async function pickAvailableUsername(
  tx: Tx,
  deps: IdentityServiceDeps,
  base: string,
): Promise<string> {
  for (let n = 2; n < MAX_USERNAME_SUFFIX_ATTEMPTS + 2; n++) {
    const attempt = suffixedUsername(base, n);
    if ((await deps.repo.users.findByUsername(tx, attempt.toLowerCase())) === undefined) {
      return attempt;
    }
  }
  throw new Error(`无法为 ${base} 分配可用用户名`);
}
