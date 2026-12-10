import {
  SESSION_COOKIE,
  bind,
  fail,
  requireUser,
  type AnyRouteBinding,
  type AppEnv,
} from "@nexus/http-kit";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { adminAccountBindings } from "./admin-bindings.ts";
import { groupBindings } from "./group-bindings.ts";
import { authErrorCodes } from "./codes.ts";
import { sessionCookie, type SessionCookie } from "./cookies.ts";
import { prodAuthBindings } from "./oidc-bindings.ts";
import { createOidcServiceFromDeps, type OidcService } from "./oidc-service.ts";
import { loginRoute, logoutRoute, meRoute, passwordRoute } from "./routes.ts";
import { createIdentityService, type IdentityService } from "./service.ts";
import type { IdentityServiceDeps, RequestTrace } from "./shared.ts";
import { accessTokenBindings } from "./token-bindings.ts";

/** 来源地址怎么从一个 HTTP 请求里取。应用层知道请求经过哪台代理，模块不知道，所以由应用传进来。 */
export type ClientIp = (c: Context<AppEnv>) => string;

export interface IdentityModuleDeps extends IdentityServiceDeps {
  clientIp: ClientIp;
}

/** 模块交给应用挂载的东西：绑好处理函数的路由，加用例。 */
export interface IdentityModule {
  bindings: readonly AnyRouteBinding[];
  service: IdentityService;
  /** 生产面认证闸、OIDC 单点登录与安全并号用例（设计 P1，2026-12-06）。 */
  oidc: OidcService;
  /** 访问闸续期之后要重发 cookie，从这里拿同一份属性，不在应用层再写一遍。 */
  sessionCookie: SessionCookie;
}

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，
 * 依赖方向检查会拦下伸进来的手。处理函数只做三件事：解析入参、调用用例、把结果交回去。
 * 登录会话的绑定在这里，管账号的绑定在 admin-bindings.ts，用户组的在 group-bindings.ts（设计 03「文件怎么分」），
 * 访问令牌的在 token-bindings.ts（设计 07），生产面 auth_request 与 OIDC 在 oidc-bindings.ts（设计 P1）。
 */
export function createIdentityModule(deps: IdentityModuleDeps): IdentityModule {
  const service = createIdentityService(deps);
  const oidc = createOidcServiceFromDeps(deps);
  const trace = (c: Context<AppEnv>): RequestTrace => ({
    ip: deps.clientIp(c),
    traceId: c.get("requestId"),
  });
  // 退出和改密要知道「是哪一条会话」：上下文里只有当前用户，所以从 cookie 里再取一次令牌。
  const token = (c: Context<AppEnv>): string => getCookie(c, SESSION_COOKIE) ?? "";
  const locked = (c: Context<AppEnv>, seconds: number) =>
    fail(c, 429, authErrorCodes.lockedOut, "这个用户名试错次数太多，稍后再试", {
      retryAfterSeconds: seconds,
    });

  return {
    service,
    oidc,
    sessionCookie,
    bindings: [
      bind(loginRoute, async (c) => {
        const result = await service.login({ ...c.req.valid("json"), ...trace(c) });
        if (result.kind === "ok") {
          sessionCookie.set(c, result.token);
          return c.json({ user: result.user }, 200);
        }
        if (result.kind === "locked") return locked(c, result.retryAfterSeconds);
        if (result.kind === "disabled")
          return fail(c, 403, authErrorCodes.accountDisabled, "账号已停用，找管理员");
        return fail(c, 401, authErrorCodes.invalidCredentials, "用户名或口令不对");
      }),
      bind(meRoute, async (c) => c.json({ user: requireUser(c) }, 200)),
      bind(logoutRoute, async (c) => {
        await service.logout({ token: token(c), ...trace(c) });
        sessionCookie.clear(c);
        return c.json({ ok: true as const }, 200);
      }),
      bind(passwordRoute, async (c) => {
        const result = await service.changePassword({
          ...c.req.valid("json"),
          token: token(c),
          ...trace(c),
        });
        switch (result.kind) {
          case "ok":
            sessionCookie.set(c, result.token);
            return c.json({ ok: true as const }, 200);
          case "no_session":
            return fail(c, 401, authErrorCodes.required, "登录已失效，请重新登录");
          case "locked":
            return locked(c, result.retryAfterSeconds);
          case "current_password_wrong":
            return fail(c, 400, authErrorCodes.currentPasswordWrong, "旧口令不对");
          case "too_weak":
            return fail(
              c,
              400,
              authErrorCodes.passwordTooWeak,
              `新口令太短，至少 ${deps.passwordMinLength} 个字符`,
            );
          case "reused":
            return fail(c, 400, authErrorCodes.passwordReused, "新口令和旧口令一样，换一个");
        }
      }),
      ...adminAccountBindings(service, deps.passwordMinLength, trace),
      ...groupBindings(service, trace),
      ...accessTokenBindings(service, trace),
      ...prodAuthBindings(oidc, sessionCookie, trace, {
        includeAuthCheck: deps.faceMode !== "dev",
      }),
    ],
  };
}

export { authErrorCodes, identityErrorCodes } from "./codes.ts";
export {
  LOGIN_FAILED,
  LOGIN_SUCCEEDED,
  LOGOUT,
  PASSWORD_CHANGED,
  SESSION_BRIDGE_EXCHANGED,
  TOKEN_CREATED,
  TOKEN_REVOKED,
  USER_BRIDGE_SYNCED,
  USER_CREATED,
  USER_DELETED,
  USER_DISABLED,
  USER_ENABLED,
  USER_PASSWORD_RESET,
  USER_UPDATED,
  loginFailedPayload,
  loginSucceededPayload,
  logoutPayload,
  passwordChangedPayload,
  sessionBridgeExchangedPayload,
  tokenCreatedPayload,
  tokenRevokedPayload,
  userBridgeSyncedPayload,
  userCreatedPayload,
  userDeletedPayload,
  userDisabledPayload,
  userEnabledPayload,
  userPasswordResetPayload,
  userUpdatedPayload,
} from "./events.ts";
export {
  GROUP_CREATED,
  GROUP_DELETED,
  GROUP_MEMBERS_CHANGED,
  GROUP_RENAMED,
  groupCreatedPayload,
  groupDeletedPayload,
  groupMembersChangedPayload,
  groupRenamedPayload,
} from "./group-events.ts";
export { USERNAME_PATTERN, TOKEN_NAME_RULE } from "./names.ts";
export { SESSION_MAX_AGE_SECONDS } from "./cookies.ts";
export { identityContract } from "./routes.ts";
export { argon2PasswordHasher } from "./password.ts";
export type { Argon2, PasswordHasher } from "./password.ts";
export { createIdentityRepo } from "./repo.ts";
export { createIdentityService } from "./service.ts";
export type { GroupRejection } from "./groups.ts";
// 账号表和用户组表的定义随出口导出（2026-11-27 账号、2026-11-28 用户组，开发面重置第 2/3 片）：
// 只给别的模块建引用约束用，别的模块不在它们上面读写数据。访问令牌表与 OIDC 表随出口导出供集成测试对账。
export {
  identityAccessTokens,
  identityGroups,
  identityOidcLinks,
  identityOidcStates,
  identityUsers,
} from "./schema.ts";
export { oidcErrorCodes, OIDC_CALLBACK_ERRORS, OIDC_LOGIN_FAILED_REASONS } from "./oidc-codes.ts";
export type { OidcCallbackError, OidcLoginFailedReason } from "./oidc-codes.ts";
export {
  OIDC_ABSORBED,
  OIDC_AUTO_CLAIMED,
  OIDC_LOGIN_FAILED,
  OIDC_LOGIN_SUCCEEDED,
  oidcAbsorbedPayload,
  oidcAutoClaimedPayload,
  oidcLoginFailedPayload,
  oidcLoginSucceededPayload,
} from "./oidc-events.ts";
export { prodAuthCompatContract, prodAuthContract } from "./oidc-routes.ts";
export { FACE_MODES } from "./oidc-schemas.ts";
export type {
  AbsorbResultView,
  AuthCheckView,
  FaceMode,
  OidcLinkView,
  OidcLogoutView,
  OidcStatusView,
} from "./oidc-schemas.ts";
export {
  createOidcHttpClient,
  defaultEndpointsFor,
  directOidcTransport,
  OIDC_DISCOVERY_TTL_MS,
  OIDC_HTTP_TIMEOUT_MS,
  OIDC_USER_AGENT,
  resolveEndpointsFromDiscovery,
  rewriteViaRelay,
} from "./oidc-client.ts";
export type {
  CreateOidcHttpClientOptions,
  DiscoveryDocument,
  OidcEndpoints,
  OidcHttpClient,
  OidcRawReply,
  OidcRawRequest,
  OidcRuntimeConfig,
  OidcTokenResult,
  OidcTransport,
  OidcUserInfo,
} from "./oidc-client.ts";
export {
  computePkce,
  defaultNextPath,
  deriveEffectiveRole,
  sanitizeNextPath,
  sanitizeOidcDisplayName,
  sanitizeOidcUsername,
} from "./oidc-helpers.ts";
export { createOidcServiceFromDeps } from "./oidc-service.ts";
export type { OidcService } from "./oidc-service.ts";
export { createFakeOidcClient } from "./testing/fake-oidc.ts";
export type { FakeOidcCallLog, FakeOidcClient, FakeOidcHandlers } from "./testing/fake-oidc.ts";
export type {
  NewOidcLink,
  NewOidcState,
  OidcLinkRecord,
  OidcLinkWithUser,
  OidcRepo,
  OidcStateRecord,
} from "./repo-oidc.ts";
export type { LoginFailedReason } from "./events.ts";
export type { UserUpdatedChanges } from "./events.ts";
export type {
  AccessTokenView,
  AuthCheckCaller,
  AuthenticatedAccessToken,
  AuthenticatedSession,
  ChangePasswordResult,
  CreateAccessTokenResult,
  CreateUserRejection,
  CreateUserResult,
  IdentityLog,
  IdentityServiceDeps,
  LoginResult,
  OnRosterChanged,
  RequestTrace,
  ResolveAppAccess,
  RevokeAccessTokenResult,
  RosterChangeNotice,
} from "./shared.ts";
export type {
  AccessTokenRecord,
  AccessTokenRepo,
  FoundAccessToken,
  NewAccessToken,
} from "./repo-tokens.ts";
export type { IdentityRepo, NewSession, NewUser, SessionRecord, UserRecord } from "./repo.ts";
export { createIdentityAclQueries } from "./acl-queries.ts";
export type { IdentityAclQueries, IdentityAclRepo, IdentityGroupSummary } from "./acl-queries.ts";
export { createIdentityBridgePort } from "./bridge-port.ts";
export type {
  BridgeRosterItemInput,
  BridgeSyncedUserView,
  CreateBridgeSessionResult,
  IdentityBridgePort,
  ResolveTicketTargetResult,
  SyncRosterBatchResult,
} from "./bridge-port.ts";
export { createIdentityBridgeRepo } from "./repo-bridge.ts";
export type { IdentityBridgeRepo } from "./repo-bridge.ts";
export type { IdentityService };
