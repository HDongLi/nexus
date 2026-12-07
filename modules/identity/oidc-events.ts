import { z } from "zod";
import { OIDC_LOGIN_FAILED_REASONS } from "./oidc-codes.ts";

/**
 * OIDC 与并号的四类审计事件（规格 PA-25，2026-12-06）。
 * source 一律为 identity；payload 严格校验键集，绝不含 code、codeVerifier、clientSecret、access_token、passwordHash。
 */

/** OIDC 回调成功种会话。subject 为用户名。 */
export const OIDC_LOGIN_SUCCEEDED = "identity.oidc.login.succeeded" as const;
/** OIDC 回调失败（含 state 无效、换票失败、账号停用等）。subject 为已知用户名或 "unknown"。 */
export const OIDC_LOGIN_FAILED = "identity.oidc.login.failed" as const;
/** 显式开启 OIDC_AUTO_CLAIM_NON_ADMIN 时首登自动认领非管理员本地账号。subject 为用户名。 */
export const OIDC_AUTO_CLAIMED = "identity.oidc.auto-claimed" as const;
/** 管理员显式安全并号成功。subject 为目标用户名。 */
export const OIDC_ABSORBED = "identity.oidc.absorbed" as const;

const uuid = z.string().uuid();
const nonEmpty = z.string().min(1);

export const oidcLoginSucceededPayload = z.strictObject({
  userId: uuid,
  issuer: nonEmpty,
  ip: nonEmpty,
  provisioned: z.boolean(),
});

export const oidcLoginFailedPayload = z.strictObject({
  ip: nonEmpty,
  reason: z.enum(OIDC_LOGIN_FAILED_REASONS),
});

export const oidcAutoClaimedPayload = z.strictObject({
  userId: uuid,
  issuer: nonEmpty,
  ip: nonEmpty,
});

export const oidcAbsorbedPayload = z.strictObject({
  sourceUserId: uuid,
  sourceUsername: nonEmpty,
  targetUserId: uuid,
  issuer: nonEmpty,
  actorId: uuid,
  movedGroupsCount: z.number().int().min(0),
});

export type OidcLoginSucceededPayload = z.output<typeof oidcLoginSucceededPayload>;
export type OidcLoginFailedPayload = z.output<typeof oidcLoginFailedPayload>;
export type OidcAutoClaimedPayload = z.output<typeof oidcAutoClaimedPayload>;
export type OidcAbsorbedPayload = z.output<typeof oidcAbsorbedPayload>;
