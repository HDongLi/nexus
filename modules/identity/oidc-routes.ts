import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  absorbRequestSchema,
  absorbResultSchema,
  authCheckQuery,
  authCheckResponseSchema,
  oidcCallbackQuery,
  oidcLinksListSchema,
  oidcLogoutSchema,
  oidcSigninQuery,
  oidcStatusSchema,
} from "./oidc-schemas.ts";

/**
 * 生产面认证闸（auth_request）、OIDC 单点登录与安全并号的路由声明（规格 PA-01，设计 P1「契约」，2026-12-06）。
 * 纯数据声明（铁律 5）：只依赖 @nexus/http-kit 与 zod，不起数据库。
 * 共 7 组路由 / 8 条 OpenAPI 操作，分进 prod-auth 与 prod-auth-compat 两个契约源，
 * 不改动既有 identityContract 的 22 条操作（守住 identity-contract.test.ts 与 events.test.ts）。
 */

const callback302Response = {
  description:
    "认证成功时 302 跳转至站内安全回跳路径并下发 nexus_session cookie；失败时 302 跳转 /login?oidc_error=<固定错误码>",
  headers: {
    Location: {
      description: "站内回跳路径或 /login?oidc_error=<封闭错误码>",
      schema: { type: "string" as const },
    },
    "Set-Cookie": {
      description: "成功时下发会话 cookie nexus_session（HttpOnly; SameSite=Lax; Path=/）",
      schema: { type: "string" as const },
    },
    "Cache-Control": {
      description: "恒为 no-store，避免代理缓存回调响应",
      schema: { type: "string" as const },
    },
  },
};

export const authCheckRoute = route("user", {
  method: "get",
  path: "/api/auth/check",
  operationId: "checkAppAuth",
  summary: "反向代理 auth_request 验票与工程可见性判定",
  description:
    "供边缘 nginx 对托管应用子路径做统一认证与授权判定。未登录回 401；不带 app 时仅探活并回空角色；带 app 时按工程可见性放行回 200，无权或工程不存在均回 403 auth_forbidden。所有分支均附 Cache-Control: no-store。",
  tags: ["prod-auth-compat"],
  request: { query: authCheckQuery },
  responses: {
    200: {
      description: "会话有效且具备访问权限",
      headers: {
        "X-Nexus-User": {
          description: "当前登录用户的用户名",
          schema: { type: "string" as const },
        },
        "X-Nexus-Role": {
          description:
            "生效角色：不带 app 时为空串，否则为 user 或 admin（支持 nx_as_user=1 降级预览）",
          schema: { type: "string" as const },
        },
        "Cache-Control": {
          description: "恒为 no-store",
          schema: { type: "string" as const },
        },
      },
      content: { "application/json": { schema: authCheckResponseSchema } },
    },
    ...errors(400, 401, 403, 500),
  },
});

export const oidcStatusRoute = route("public", {
  method: "get",
  path: `${API_PREFIX}/auth/oidc/status`,
  operationId: "getOidcStatus",
  summary: "查询 OIDC 启用状态与当前部署面模式",
  description:
    "返回是否启用 OIDC、登录按钮展示的提供方名称以及部署面模式，绝不包含密钥或中继地址。",
  tags: ["prod-auth"],
  responses: {
    200: json(oidcStatusSchema, "OIDC 启用状态"),
    ...errors(500),
  },
});

export const oidcSigninRoute = route("public", {
  method: "get",
  path: `${API_PREFIX}/auth/oidc/signin`,
  operationId: "startOidcSignin",
  summary: "发起 OIDC PKCE S256 授权跳转",
  description:
    "生成随机 state 与 PKCE S256 code_verifier 并落库，302 跳转至真 OIDC_ISSUER 授权页（不走中继地址）。OIDC 未配置时回 404 oidc_not_configured。",
  tags: ["prod-auth"],
  request: { query: oidcSigninQuery },
  responses: {
    302: {
      description: "302 跳转至身份中心授权页",
      headers: {
        Location: {
          description: "真 OIDC_ISSUER 的授权端点 URL（带 PKCE S256 参数）",
          schema: { type: "string" as const },
        },
        "Cache-Control": {
          description: "恒为 no-store",
          schema: { type: "string" as const },
        },
      },
    },
    ...errors(400, 404, 500),
  },
});

export const oidcCallbackRoute = route("public", {
  method: "get",
  path: `${API_PREFIX}/auth/oidc/callback`,
  operationId: "completeOidcCallback",
  summary: "OIDC 授权回调换票并种会话",
  description:
    "原子单次核销 state 状态票，异步换票与拉取 userinfo，解析或首登创建 JIT 本地账号并种下会话 cookie。",
  tags: ["prod-auth"],
  request: { query: oidcCallbackQuery },
  responses: {
    302: callback302Response,
    ...errors(500),
  },
});

export const compatOidcCallbackRoute = route("public", {
  method: "get",
  path: "/signin-oidc",
  operationId: "compatOidcCallback",
  summary: "OIDC 授权回调兼容入口（/signin-oidc）",
  description: "与 /api/v1/auth/oidc/callback 共用同一回调处理逻辑，兼容既有的 IdP 回调地址登记。",
  tags: ["prod-auth-compat"],
  request: { query: oidcCallbackQuery },
  responses: {
    302: callback302Response,
    ...errors(500),
  },
});

export const oidcLogoutRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/auth/oidc/logout`,
  operationId: "oidcLogout",
  summary: "退出登录并按会话来源返回 IdP 注销地址",
  description:
    "删除服务端会话并清除 nexus_session cookie；仅当会话由 OIDC 签发且 OIDC 已启用时返回真 OIDC_ISSUER 的 end_session_endpoint，否则返回 null。",
  tags: ["prod-auth"],
  responses: {
    200: {
      description: "已退出登录，响应头清除会话 cookie",
      headers: {
        "Set-Cookie": {
          description: "清除会话 cookie nexus_session：Max-Age=0，Expires 是过去的时间",
          schema: { type: "string" as const },
        },
      },
      content: { "application/json": { schema: oidcLogoutSchema } },
    },
    ...errors(401, 403, 500),
  },
});

export const listOidcLinksRoute = route("admin", {
  method: "get",
  path: `${API_PREFIX}/identity/oidc-links`,
  operationId: "listOidcLinks",
  summary: "查看全部外部 OIDC 身份绑定",
  description: "仅管理员可见，按最近登录时间降序返回外部绑定与本地账号标识，不含任何凭据原文。",
  tags: ["prod-auth"],
  responses: {
    200: json(oidcLinksListSchema, "全部外部身份绑定"),
    ...errors(401, 403, 500),
  },
});

export const absorbOidcAccountRoute = route("admin", {
  method: "post",
  path: `${API_PREFIX}/identity/sso-absorb`,
  operationId: "absorbOidcAccount",
  summary: "管理员显式安全并号（sso-absorb）",
  description:
    "在单一事务内将无本地口令、非管理员的纯 OIDC JIT 账号的外部绑定与用户组成员关系并入目标账号，吊销源会话与访问令牌并删除源账号。",
  tags: ["prod-auth"],
  request: {
    body: { required: true, content: { "application/json": { schema: absorbRequestSchema } } },
  },
  responses: {
    200: json(absorbResultSchema, "并号成功"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

/** 生产面认证主契约（6 条 /api/v1 路由）。 */
export const prodAuthContract = {
  name: "prod-auth",
  routes: [
    oidcStatusRoute,
    oidcSigninRoute,
    oidcCallbackRoute,
    oidcLogoutRoute,
    listOidcLinksRoute,
    absorbOidcAccountRoute,
  ],
} as const;

/** 生产面认证兼容面契约（/api/auth/check 与 /signin-oidc）。 */
export const prodAuthCompatContract = {
  name: "prod-auth-compat",
  routes: [authCheckRoute, compatOidcCallbackRoute],
} as const;
