import type { MiddlewareHandler } from "hono";
import { fail, type AppEnv } from "@nexus/http-kit";
import { authErrorCodes, type IdentityModule } from "@nexus/identity";
import { secretFromAuthorization } from "./git-authorization.ts";

/**
 * Git 闸：第二道访问闸（设计 07「访问闸怎么改」，规格 GA-05 到 GA-10、GA-13，2026-12-02）。
 * 挂在 `/git` 整段前缀上（含 `/git` 本身），只认 `Authorization` 里的访问令牌，不读 cookie。
 * 和挂在 `/api/v1/*` 上的那一道（identity-verifier.ts）并列，各管一段路径、各认各的凭据；
 * `/api/v1/` 下的路由照旧不认 `Authorization` 头（规格 I-21、GA-08）。
 *
 * 不过来源校验（规格 GA-09，I-35 的唯一例外）：跨站请求伪造靠的是浏览器自动带 cookie，`/git/` 下的请求不认 cookie，
 * 别的页面伪造不出一次带令牌的请求——`Authorization` 不是浏览器能跨源自动加的头。所以 originGuard 照旧只挂在 `/api/v1/*` 上。
 */

/** 所有 401 一个样子：不告诉人手里的令牌曾经有效过（同登录那句的理由）。 */
export const GIT_TOKEN_REQUIRED_MESSAGE =
  "克隆和推送要带访问令牌：账号菜单里建一个，Git 问口令时填它";

export function createGitTokenVerifier(identity: IdentityModule): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const secret = secretFromAuthorization(c.req.header("authorization"));
    const auth =
      secret === undefined ? undefined : await identity.service.authenticateAccessToken(secret);
    if (auth === undefined) {
      c.header("WWW-Authenticate", 'Basic realm="nexus"');
      return fail(c, 401, authErrorCodes.required, GIT_TOKEN_REQUIRED_MESSAGE);
    }
    // 放行时放进上下文三样：user、groupIds（可见性要用）、accessTokenId（推送事件要带，规格 GA-21）。
    c.set("user", auth.user);
    c.set("groupIds", auth.groupIds);
    c.set("accessTokenId", auth.tokenId);
    return next();
  };
}
