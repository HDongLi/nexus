import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import {
  createAccessTokenRoute,
  listAccessTokensRoute,
  revokeAccessTokenRoute,
} from "./access-token-routes.ts";
import type { IdentityService } from "./service.ts";
import type { RequestTrace } from "./shared.ts";

/**
 * 访问令牌的三条路由，绑到用例上（规格 GA-25 到 GA-31，2026-12-02）。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。index.ts 把这份清单汇进模块。
 * 失败码不新增：找不到（不存在、不是自己的）是 not_found，名字不合是 invalid_request。
 */

const NOT_FOUND_MESSAGE = "没有这个访问令牌";

export function accessTokenBindings(
  service: IdentityService,
  trace: (c: Context<AppEnv>) => RequestTrace,
): AnyRouteBinding[] {
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
  return [
    bind(listAccessTokensRoute, async (c) => {
      const accessTokens = await service.listAccessTokens(requireUser(c).id);
      return c.json({ accessTokens }, 200);
    }),
    bind(createAccessTokenRoute, async (c) => {
      const result = await service.createAccessToken({
        ...c.req.valid("json"),
        userId: requireUser(c).id,
        ...trace(c),
      });
      if (result.kind === "ok") {
        return c.json({ accessToken: result.accessToken, secret: result.secret }, 201);
      }
      return fail(c, 400, "invalid_request", "令牌名字不合规");
    }),
    bind(revokeAccessTokenRoute, async (c) => {
      const result = await service.revokeAccessToken({
        userId: requireUser(c).id,
        tokenId: c.req.valid("param").tokenId,
        ...trace(c),
      });
      if (result.kind === "ok") return c.json({ ok: true as const }, 200);
      return notFound(c);
    }),
  ];
}
