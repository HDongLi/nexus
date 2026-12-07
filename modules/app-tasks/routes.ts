import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  createAppTaskTokenRequest,
  issuedAppTaskTokenResponse,
  listAppTaskTokensQuery,
  listAppTaskTokensResponse,
  okResponse,
  singleAppTaskTokenResponse,
  tokenIdParam,
  updateAppTaskTokenRequest,
} from "./schemas.ts";

/**
 * 托管应用任务投递模块 5 条管理面路由声明（AT-01、AT-05..AT-09，设计 P4，2026-12-07）。
 * 纯数据声明（铁律 5）：只依赖 @nexus/http-kit 与 schemas.ts，生成契约时不起数据库。
 * 全部声明为 admin（挂 cookieSession），不接受回环免鉴权或普通成员访问。
 */

const BASE = `${API_PREFIX}/app-tasks/tokens`;
const ITEM = `${BASE}/{tokenId}`;
const TAG = ["app-tasks"];

export const listAppTaskTokensRoute = route("admin", {
  method: "get",
  path: BASE,
  operationId: "listAppTaskTokens",
  summary: "查询应用投递令牌清单",
  description:
    "列出托管应用任务投递令牌的元数据（可选按 projectId 过滤），按创建时间降序返回；绝不返回明文 secret 或散列。",
  tags: TAG,
  request: { query: listAppTaskTokensQuery },
  responses: {
    200: json(listAppTaskTokensResponse, "令牌清单"),
    ...errors(400, 401, 403, 500),
  },
});

export const createAppTaskTokenRoute = route("admin", {
  method: "post",
  path: BASE,
  operationId: "createAppTaskToken",
  summary: "为工程签发应用投递令牌",
  description:
    "为指定工程生成一枚 256 位随机熵的 nx_task_ Bearer 令牌，库内仅存 SHA-256 散列与展示前缀；完整明文 secret 仅本次 201 返回一次。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createAppTaskTokenRequest } },
    },
  },
  responses: {
    201: json(issuedAppTaskTokenResponse, "已签发令牌与一次性明文"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const updateAppTaskTokenRoute = route("admin", {
  method: "patch",
  path: ITEM,
  operationId: "updateAppTaskToken",
  summary: "修改应用投递令牌名称或限频",
  description:
    "局部更新令牌名称、每分钟限频或当日新建上限（绑定工程不可变）；原值重发回 200 且不写库、不发事件。",
  tags: TAG,
  request: {
    params: tokenIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateAppTaskTokenRequest } },
    },
  },
  responses: {
    200: json(singleAppTaskTokenResponse, "更新后的令牌元数据"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const rotateAppTaskTokenRoute = route("admin", {
  method: "post",
  path: `${ITEM}/rotate`,
  operationId: "rotateAppTaskToken",
  summary: "轮换应用投递令牌密文",
  description:
    "以新密文替换原散列与展示前缀，旧密文立时失效；令牌编号、绑定工程、限频配置与当前窗口已用计数保持连续。新明文仅本次 200 返回一次。",
  tags: TAG,
  request: { params: tokenIdParam },
  responses: {
    200: json(issuedAppTaskTokenResponse, "轮换后的令牌与一次性新明文"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const revokeAppTaskTokenRoute = route("admin", {
  method: "delete",
  path: ITEM,
  operationId: "revokeAppTaskToken",
  summary: "吊销应用投递令牌",
  description:
    "删除令牌记录并令其立即失效；该令牌此前已入队的历史任务不受影响，同工程之后可复用该名称。",
  tags: TAG,
  request: { params: tokenIdParam },
  responses: {
    200: json(okResponse, "已吊销"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const appTasksContract = {
  name: "app-tasks",
  routes: [
    listAppTaskTokensRoute,
    createAppTaskTokenRoute,
    updateAppTaskTokenRoute,
    rotateAppTaskTokenRoute,
    revokeAppTaskTokenRoute,
  ],
} as const;
