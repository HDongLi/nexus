import type { CurrentUser } from "@nexus/contracts";
import type { Tx } from "@nexus/db";
import { LOGOUT } from "./events.ts";
import { absorbOidcAccount, type AbsorbAccountResult } from "./oidc-absorb.ts";
import { createOidcHttpClient, type OidcHttpClient, type OidcUserInfo } from "./oidc-client.ts";
import type { OidcCallbackError, OidcLoginFailedReason } from "./oidc-codes.ts";
import { OIDC_LOGIN_FAILED } from "./oidc-events.ts";
import {
  computePkce,
  deriveEffectiveRole,
  newCodeVerifier,
  newOidcState,
  sanitizeNextPath,
} from "./oidc-helpers.ts";
import { finishOidcLogin } from "./oidc-login.ts";
import type {
  AuthCheckView,
  FaceMode,
  OidcLinkView,
  OidcLogoutView,
  OidcStatusView,
} from "./oidc-schemas.ts";
import {
  createIdentityContext,
  type AuthCheckCaller,
  type IdentityContext,
  type IdentityServiceDeps,
  type RequestTrace,
} from "./shared.ts";
import { hashToken, newSessionToken } from "./tokens.ts";

/**
 * 生产面认证闸与 OIDC 单点登录用例（规格 PA-05..PA-22，2026-12-06）。
 * 从 service.ts 拆出，守住 service.ts ≤ 300 行与单文件 ≤ 400 行的上限（铁律 8）。
 */

export const OIDC_STATE_TTL_MS = 600 * 1000;
export const OIDC_DEFAULT_MAX_STATES = 1000;
const DEFAULT_PROVIDER_NAME = "企业账号";

export type StartSigninResult = { kind: "ok"; location: string } | { kind: "not_configured" };

export type CompleteCallbackResult =
  | { kind: "ok"; nextPath: string; token: string }
  | { kind: "error"; error: OidcCallbackError };

export type CheckAppAccessResult =
  | { kind: "ok"; body: AuthCheckView; headerUser: string; headerRole: "" | "user" | "admin" }
  | { kind: "forbidden" };

export interface OidcService {
  status(): OidcStatusView;
  startSignin(input: {
    next?: string | undefined;
    prompt?: "login" | "select_account" | undefined;
  }): Promise<StartSigninResult>;
  completeCallback(
    input: RequestTrace & {
      code?: string | undefined;
      state?: string | undefined;
      error?: string | undefined;
      errorDescription?: string | undefined;
    },
  ): Promise<CompleteCallbackResult>;
  logoutWithOidc(input: RequestTrace & { token: string }): Promise<OidcLogoutView>;
  checkAppAccess(input: {
    user: CurrentUser;
    groupIds: string[];
    app?: string | undefined;
    asUserCookie?: string | undefined;
  }): Promise<CheckAppAccessResult>;
  listOidcLinks(): Promise<OidcLinkView[]>;
  absorbAccount(
    input: RequestTrace & { operatorId: string; sourceUserId: string; targetUserId: string },
  ): Promise<AbsorbAccountResult>;
}

export function createOidcServiceFromDeps(deps: IdentityServiceDeps): OidcService {
  return createOidcService(createIdentityContext(deps));
}

export function createOidcService(ctx: IdentityContext): OidcService {
  const faceMode: FaceMode = ctx.deps.faceMode ?? "all";
  const maxStates = ctx.deps.oidcMaxStates ?? OIDC_DEFAULT_MAX_STATES;
  const client: OidcHttpClient = ctx.deps.oidcClient ?? createOidcHttpClient({ now: ctx.now });

  const emitFailure = async (
    tx: Tx | undefined,
    subject: string,
    reason: OidcLoginFailedReason,
    trace: RequestTrace,
  ): Promise<void> => {
    await ctx.emit(tx, OIDC_LOGIN_FAILED, subject, { ip: trace.ip, reason }, trace.traceId);
  };

  return {
    status(): OidcStatusView {
      const oidc = ctx.deps.oidc;
      return {
        enabled: oidc !== undefined,
        providerName: oidc?.providerName ?? ctx.deps.oidcProviderName ?? DEFAULT_PROVIDER_NAME,
        faceMode,
      };
    },

    async startSignin(input): Promise<StartSigninResult> {
      const config = ctx.deps.oidc;
      if (config === undefined) return { kind: "not_configured" };
      const endpoints = await client.resolveEndpoints(config);
      const state = newOidcState();
      const codeVerifier = newCodeVerifier();
      const codeChallenge = computePkce(codeVerifier);
      const nextPath = sanitizeNextPath(input.next, faceMode);
      const at = ctx.now();
      const expiresAt = new Date(at.getTime() + OIDC_STATE_TTL_MS);
      const stateHash = await hashToken(state);

      await ctx.deps.db.transaction(async (tx) => {
        await ctx.deps.repo.oidc.saveState(
          tx,
          { stateHash, codeVerifier, nextPath, expiresAt, createdAt: at },
          at,
          maxStates,
        );
      });

      // 浏览器跳转恒指向真 OIDC_ISSUER 的 authorizationEndpoint（PA-12）。
      const authorizeUrl = new URL(endpoints.authorizationEndpoint);
      authorizeUrl.searchParams.set("client_id", config.clientId);
      authorizeUrl.searchParams.set("redirect_uri", config.redirectUri);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("scope", config.scopes);
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("code_challenge", codeChallenge);
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      if (input.prompt === "login" || input.prompt === "select_account") {
        authorizeUrl.searchParams.set("prompt", input.prompt);
      }
      return { kind: "ok", location: authorizeUrl.toString() };
    },

    async completeCallback(input): Promise<CompleteCallbackResult> {
      const config = ctx.deps.oidc;
      if (config === undefined) {
        return { kind: "error", error: "not_configured" };
      }
      const trace: RequestTrace = { ip: input.ip, traceId: input.traceId };
      const at = ctx.now();

      // IdP 明确拒绝（如 access_denied）：顺手清掉 state，不发起换票（PA-17）。
      if (input.error !== undefined && input.error.trim() !== "") {
        if (input.state !== undefined && input.state !== "") {
          await ctx.deps.repo.oidc.deleteState(ctx.deps.db, await hashToken(input.state));
        }
        ctx.deps.log?.warn(
          {
            requestId: input.traceId,
            phase: "provider_callback",
            providerError: input.error,
            providerErrorDescription: input.errorDescription,
          },
          "OIDC 身份中心返回拒绝",
        );
        await emitFailure(undefined, "unknown", "provider_denied", trace);
        return { kind: "error", error: "provider_denied" };
      }

      if (input.state === undefined || input.state === "") {
        await emitFailure(undefined, "unknown", "invalid_state", trace);
        return { kind: "error", error: "invalid_state" };
      }

      // 单条原子语句核销 state：不存在、已过期或已使用过均不换票（PA-15）。
      const ticket = await ctx.deps.repo.oidc.consumeState(
        ctx.deps.db,
        await hashToken(input.state),
        at,
      );
      if (ticket === undefined) {
        await emitFailure(undefined, "unknown", "invalid_state", trace);
        return { kind: "error", error: "invalid_state" };
      }

      if (input.code === undefined || input.code.trim() === "") {
        ctx.deps.log?.warn(
          { requestId: input.traceId, phase: "token_exchange" },
          "OIDC 回调缺少 code",
        );
        await emitFailure(undefined, "unknown", "token_exchange_failed", trace);
        return { kind: "error", error: "token_exchange_failed" };
      }

      let accessToken: string;
      let endpoints: Awaited<ReturnType<OidcHttpClient["resolveEndpoints"]>>;
      try {
        endpoints = await client.resolveEndpoints(config);
        const exchanged = await client.exchangeCode({
          config,
          tokenEndpoint: endpoints.tokenEndpoint,
          code: input.code,
          codeVerifier: ticket.codeVerifier,
        });
        accessToken = exchanged.accessToken;
      } catch (err) {
        ctx.deps.log?.warn(
          { requestId: input.traceId, phase: "token_exchange", err },
          "OIDC 换票失败",
        );
        await emitFailure(undefined, "unknown", "token_exchange_failed", trace);
        return { kind: "error", error: "token_exchange_failed" };
      }

      let userinfo: OidcUserInfo;
      try {
        userinfo = await client.fetchUserInfo({
          config,
          userinfoEndpoint: endpoints.userinfoEndpoint,
          accessToken,
        });
        if (userinfo.sub.trim() === "") {
          throw new Error("OIDC userinfo 响应缺少 sub");
        }
      } catch (err) {
        ctx.deps.log?.warn(
          { requestId: input.traceId, phase: "userinfo", err },
          "OIDC 拉取 userinfo 失败",
        );
        await emitFailure(undefined, "unknown", "userinfo_failed", trace);
        return { kind: "error", error: "userinfo_failed" };
      }

      const token = newSessionToken();
      const tokenHash = await hashToken(token);
      const outcome = await finishOidcLogin(ctx, {
        config,
        userinfo: { ...userinfo, sub: userinfo.sub.trim() },
        tokenHash,
        at,
        trace,
      });
      if (outcome.kind === "disabled") {
        return { kind: "error", error: "account_disabled" };
      }
      return { kind: "ok", nextPath: ticket.nextPath, token };
    },

    async logoutWithOidc(input): Promise<OidcLogoutView> {
      const live = await ctx.liveSession(input.token);
      let authMethod: string | undefined;
      if (live !== undefined) {
        authMethod = live.session.authMethod;
        await ctx.deps.db.transaction(async (tx) => {
          await ctx.deps.repo.sessions.delete(tx, live.session.id);
          await ctx.emit(
            tx,
            LOGOUT,
            live.account.username,
            { userId: live.account.id, ip: input.ip },
            input.traceId,
          );
        });
      }
      const config = ctx.deps.oidc;
      if (authMethod === "oidc" && config !== undefined) {
        const endpoints = await client.resolveEndpoints(config);
        return { ok: true, endSessionUrl: endpoints.endSessionEndpoint };
      }
      return { ok: true, endSessionUrl: null };
    },

    async checkAppAccess(input): Promise<CheckAppAccessResult> {
      // 无 app 查询参数：仅做会话探活，X-Nexus-Role 恒为空串（PA-06）。
      if (input.app === undefined) {
        return {
          kind: "ok",
          body: { user: input.user, role: "" },
          headerUser: input.user.username,
          headerRole: "",
        };
      }
      const caller: AuthCheckCaller = {
        id: input.user.id,
        isAdmin: input.user.isAdmin,
        groupIds: input.groupIds,
      };
      const allowed =
        ctx.deps.resolveAppAccess === undefined
          ? false
          : await ctx.deps.resolveAppAccess(caller, input.app);
      if (!allowed) return { kind: "forbidden" };
      const role = deriveEffectiveRole(input.user.isAdmin, input.asUserCookie);
      return {
        kind: "ok",
        body: { user: input.user, role },
        headerUser: input.user.username,
        headerRole: role,
      };
    },

    async listOidcLinks(): Promise<OidcLinkView[]> {
      const rows = await ctx.deps.repo.oidc.listAllLinks(ctx.deps.db);
      return rows.map(({ link, user }) => ({
        id: link.id,
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        hasPassword: user.passwordHash !== null,
        isAdmin: user.isAdmin,
        issuer: link.issuer,
        subject: link.subject,
        lastLoginAt: link.lastLoginAt.toISOString(),
      }));
    },

    absorbAccount: (input) => absorbOidcAccount(ctx, input),
  };
}
