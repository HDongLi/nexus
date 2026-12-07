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
import { authErrorCodes, identityErrorCodes } from "./codes.ts";
import type { SessionCookie } from "./cookies.ts";
import { oidcErrorCodes } from "./oidc-codes.ts";
import {
  absorbOidcAccountRoute,
  authCheckRoute,
  compatOidcCallbackRoute,
  listOidcLinksRoute,
  oidcCallbackRoute,
  oidcLogoutRoute,
  oidcSigninRoute,
  oidcStatusRoute,
} from "./oidc-routes.ts";
import type { OidcService } from "./oidc-service.ts";
import type { RequestTrace } from "./shared.ts";

/**
 * 生产面认证闸、OIDC 单点登录与安全并号的路由绑定（设计 P1「模块边界」，2026-12-06）。
 * 处理函数只做解析入参、调 OidcService、回 HTTP 响应。
 */

const AS_USER_COOKIE = "nx_as_user";

export function prodAuthBindings(
  oidc: OidcService,
  sessionCookie: SessionCookie,
  trace: (c: Context<AppEnv>) => RequestTrace,
  options: { includeAuthCheck: boolean },
): AnyRouteBinding[] {
  const handleCallback = async (
    c: Context<AppEnv>,
    query: {
      code?: string | undefined;
      state?: string | undefined;
      error?: string | undefined;
      error_description?: string | undefined;
    },
  ): Promise<Response> => {
    const result = await oidc.completeCallback({
      code: query.code,
      state: query.state,
      error: query.error,
      errorDescription: query.error_description,
      ...trace(c),
    });
    c.header("Cache-Control", "no-store");
    if (result.kind === "ok") {
      sessionCookie.set(c, result.token);
      return c.redirect(result.nextPath, 302);
    }
    // 失败时只拼封闭枚举错误码，绝不泄露上游原始报错（PA-17）。
    return c.redirect(`/login?oidc_error=${result.error}`, 302);
  };

  const bindings: AnyRouteBinding[] = [
    bind(oidcStatusRoute, (c) => c.json(oidc.status(), 200)),
    bind(oidcSigninRoute, async (c) => {
      const query = c.req.valid("query");
      const result = await oidc.startSignin({ next: query.next, prompt: query.prompt });
      c.header("Cache-Control", "no-store");
      if (result.kind === "not_configured") {
        return fail(c, 404, oidcErrorCodes.notConfigured, "当前未启用企业单点登录");
      }
      return c.redirect(result.location, 302);
    }),
    bind(oidcCallbackRoute, (c) => handleCallback(c, c.req.valid("query"))),
    bind(compatOidcCallbackRoute, (c) => handleCallback(c, c.req.valid("query"))),
    bind(oidcLogoutRoute, async (c) => {
      const token = getCookie(c, SESSION_COOKIE) ?? "";
      const result = await oidc.logoutWithOidc({ token, ...trace(c) });
      sessionCookie.clear(c);
      return c.json(result, 200);
    }),
    bind(listOidcLinksRoute, async (c) => c.json({ links: await oidc.listOidcLinks() }, 200)),
    bind(absorbOidcAccountRoute, async (c) => {
      const body = c.req.valid("json");
      const result = await oidc.absorbAccount({
        operatorId: requireUser(c).id,
        sourceUserId: body.sourceUserId,
        targetUserId: body.targetUserId,
        ...trace(c),
      });
      switch (result.kind) {
        case "ok":
          return c.json(
            {
              ok: true as const,
              targetUserId: result.targetUserId,
              movedGroupsCount: result.movedGroupsCount,
            },
            200,
          );
        case "same_user":
          return fail(c, 400, "invalid_request", "源账号和目标账号不能是同一个");
        case "self_change":
          return fail(c, 409, identityErrorCodes.selfChange, "不能将当前登录的自己作为并号源账号");
        case "not_found":
          return fail(c, 404, "not_found", "源账号或目标账号不存在");
        case "source_invalid":
          return fail(
            c,
            409,
            oidcErrorCodes.absorbSourceInvalid,
            "源账号必须是无本地口令、非管理员且带有 OIDC 绑定的自动建号账号",
          );
        case "target_already_linked":
          return fail(
            c,
            409,
            oidcErrorCodes.targetAlreadyLinked,
            "目标账号在该身份中心下已经绑定了其他外部身份",
          );
        case "has_projects":
          return fail(
            c,
            409,
            identityErrorCodes.userHasProjects,
            "源账号创建过工程，不能直接并号删除",
          );
      }
    }),
  ];

  // dev 模式不挂载 GET /api/auth/check（设计 P1「组合根与面模式隔离」）。
  if (options.includeAuthCheck) {
    bindings.unshift(
      bind(authCheckRoute, async (c) => {
        const query = c.req.valid("query");
        const result = await oidc.checkAppAccess({
          user: requireUser(c),
          groupIds: c.get("groupIds") ?? [],
          app: query.app,
          asUserCookie: getCookie(c, AS_USER_COOKIE),
        });
        c.header("Cache-Control", "no-store");
        if (result.kind === "forbidden") {
          // 不可见与不存在回逐字相同的 403 且不设 X-Nexus-User / X-Nexus-Role（PA-07）。
          return fail(c, 403, authErrorCodes.forbidden, "没有权限访问这个应用");
        }
        c.header("X-Nexus-User", result.headerUser);
        c.header("X-Nexus-Role", result.headerRole);
        return c.json(result.body, 200);
      }),
    );
  }

  return bindings;
}
