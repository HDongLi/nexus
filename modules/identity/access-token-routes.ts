import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import { TOKEN_NAME_RULE, tokenNameAccepted } from "./names.ts";

/**
 * 访问令牌的三条路由（规格 GA-25 的表，2026-12-02）。只有形状，没有行为。
 * 都是 user 级：令牌是每人自己管的，管理员在这里也是普通人，没有替别人建、看别人令牌的路由。
 * 只依赖 `@nexus/http-kit`、`zod` 和纯规则的 `names.ts`（铁律 5）。
 */

/** 恰好四个键，都是字符串；时间是带时区的 ISO 8601；`lastUsedAt` 从没用过是 null（规格「路由与总则」）。 */
export const accessTokenSchema = z.strictObject({
  id: z.string().uuid(),
  name: z.string().min(1),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
});

/** 去掉首尾空白后 1 到 64 个码点，不含控制字符（规格 GA-27）。 */
const tokenName = z
  .string()
  .describe(TOKEN_NAME_RULE)
  .refine(tokenNameAccepted, { message: TOKEN_NAME_RULE });

/** 严格对象：多一个键（比如 userId）算不合形状，400（规格 GA-26）。 */
export const createAccessTokenRequest = z.strictObject({ name: tokenName });

const tokenParams = z.strictObject({ tokenId: z.string().uuid() });
const okResponse = z.strictObject({ ok: z.literal(true) });

export const listAccessTokensRoute = route("user", {
  method: "get",
  path: `${API_PREFIX}/access-tokens`,
  operationId: "listAccessTokens",
  summary: "访问令牌清单",
  description: "只有当前登录的人自己的令牌，新的在前。每条恰好四个键，没有原文。",
  tags: ["identity"],
  responses: {
    200: json(
      z.strictObject({ accessTokens: z.array(accessTokenSchema) }),
      "当前登录的人自己的访问令牌，新的在前",
    ),
    ...errors(401, 500),
  },
});

export const createAccessTokenRoute = route("user", {
  method: "post",
  path: `${API_PREFIX}/access-tokens`,
  operationId: "createAccessToken",
  summary: "建访问令牌",
  description:
    "名字不要求唯一。成功回令牌和它的原文 secret：原文只在这一个响应里出现一次，之后任何响应、日志、事件里都没有它；Git 问口令时填它。",
  tags: ["identity"],
  request: {
    body: { required: true, content: { "application/json": { schema: createAccessTokenRequest } } },
  },
  responses: {
    201: json(
      z.strictObject({ accessToken: accessTokenSchema, secret: z.string().min(1) }),
      "建好了。secret 是原文，只显示这一次",
    ),
    ...errors(400, 401, 403, 500),
  },
});

export const revokeAccessTokenRoute = route("user", {
  method: "delete",
  path: `${API_PREFIX}/access-tokens/{tokenId}`,
  operationId: "revokeAccessToken",
  summary: "吊销访问令牌",
  description:
    "只能吊销自己的。别人的令牌、不存在的编号都回 404，那个令牌不动。吊销后它随即在 Git 端点上失效。",
  tags: ["identity"],
  request: { params: tokenParams },
  responses: {
    200: json(okResponse, "已吊销"),
    ...errors(401, 403, 404, 500),
  },
});
