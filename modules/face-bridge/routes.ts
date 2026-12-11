import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import {
  applyBridgeAiGatewayRouteM2mRoute,
  listBridgeAiGatewayNodesRoute,
  syncBridgeAiGatewayTelemetryM2mRoute,
} from "./routes-gateway.ts";
import {
  bridgeStatusResponseSchema,
  createBridgeSsoTicketRequestSchema,
  createBridgeSsoTicketResponseSchema,
  exchangeBridgeSsoTicketRequestSchema,
  exchangeBridgeSsoTicketResponseSchema,
  forwardBridgeFeedbackM2mRequestSchema,
  forwardBridgeFeedbackM2mResponseSchema,
  issueBridgeTicketM2mRequestSchema,
  issueBridgeTicketM2mResponseSchema,
  listBridgeSyncedUsersResponseSchema,
  syncBridgeRosterM2mRequestSchema,
  syncBridgeRosterM2mResponseSchema,
  writebackBridgeFeedbackM2mRequestSchema,
  writebackBridgeFeedbackM2mResponseSchema,
} from "./schemas.ts";

/**
 * 跨面协同桥 8 条 HTTP 路由纯数据声明（2026-12-10 T-0117，设计 2B §5.1）。
 * 4 条机间路由统一挂在 /api/v1/bridge/m2m/* 并在 OpenAPI 声明为 public（不污染顶层单 cookieSession 契约锁），
 * 实际请求由应用层 faceBridgeM2mGuard 强制核验 HMAC-SHA256 常量时间签名、±300s 窗口与原子 Nonce 防重放。
 */

const BASE = `${API_PREFIX}/bridge`;
const M2M = `${BASE}/m2m`;

export const getBridgeStatusRoute = route("user", {
  method: "get",
  path: `${BASE}/status`,
  operationId: "getBridgeStatus",
  summary: "查询跨面协同桥运行状态",
  description:
    "返回当前节点跨面桥模式（disabled/prod/dev）、本节点短名、目标研发工作台 Origin 与已登记对端节点清单。",
  tags: ["face-bridge"],
  responses: {
    200: json(bridgeStatusResponseSchema, "跨面协同桥运行状态"),
    ...errors(401, 500),
  },
});

export const createBridgeSsoTicketRoute = route("user", {
  method: "post",
  path: `${BASE}/sso-tickets`,
  operationId: "createBridgeSsoTicket",
  summary: "Prod 发起前往 Dev 的一次性单点换票",
  description:
    "已登录 Prod 用户请求签发 60 秒一次性跨面换票跳转地址（票据置于 URL #fragment 防日志与 Referer 泄露）。未启用跨面桥回 409 bridge_not_configured；撞上 Dev 原生或异源账号回 403 bridge_account_conflict；对端不可达回 502 bridge_peer_unreachable。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: createBridgeSsoTicketRequestSchema } },
    },
  },
  responses: {
    201: json(createBridgeSsoTicketResponseSchema, "一次性跨面换票跳转地址与有效秒数"),
    ...errors(400, 401, 403, 409, 429, 500, 502),
  },
});

export const exchangeBridgeSsoTicketRoute = route("public", {
  method: "post",
  path: `${BASE}/sso-exchange`,
  operationId: "exchangeBridgeSsoTicket",
  summary: "Dev 原子销毁一次性票据并建立研发会话",
  description:
    "凭 URL #fragment 剥离出的一次性票据原子销毁换取 Dev 标准 nexus_session Cookie（auth_method='bridge'）。过期、重放、无效或账号已停用统一回 401 bridge_ticket_invalid。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: exchangeBridgeSsoTicketRequestSchema } },
    },
  },
  responses: {
    200: {
      description: "兑换成功，下发会话 cookie nexus_session 并返回当前用户与安全站内回跳路径",
      headers: {
        "Set-Cookie": {
          description: "下发会话 cookie nexus_session（HttpOnly, SameSite=Lax, Path=/）",
          schema: { type: "string" as const },
        },
      },
      content: { "application/json": { schema: exchangeBridgeSsoTicketResponseSchema } },
    },
    ...errors(400, 401, 403, 500),
  },
});

export const listBridgeSyncedUsersRoute = route("user", {
  method: "get",
  path: `${BASE}/synced-users`,
  operationId: "listBridgeSyncedUsers",
  summary: "Dev 查询已同步跨面无口令用户来源清单",
  description: "返回所有经跨面桥同步至 Dev 的用户编号、用户名、来源生产节点与最近同步时间。",
  tags: ["face-bridge"],
  responses: {
    200: json(listBridgeSyncedUsersResponseSchema, "已同步跨面用户来源清单"),
    ...errors(401, 500),
  },
});

export const syncBridgeRosterM2mRoute = route("public", {
  method: "post",
  path: `${M2M}/roster`,
  operationId: "syncBridgeRosterM2m",
  summary: "机间同步无口令用户名单（Prod → Dev）",
  description:
    "受 faceBridgeM2mGuard HMAC-SHA256 与 Nonce 防重放保护。在 Dev 物化/更新同源无口令用户，保护本机原生账号与异源账号不被覆盖，停用同步同事务吊销 Dev 会话与 Git PAT。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: syncBridgeRosterM2mRequestSchema } },
    },
  },
  responses: {
    200: json(syncBridgeRosterM2mResponseSchema, "批次同步计数与冲突跳过统计"),
    ...errors(400, 401, 403, 413, 500),
  },
});

export const issueBridgeTicketM2mRoute = route("public", {
  method: "post",
  path: `${M2M}/tickets`,
  operationId: "issueBridgeTicketM2m",
  summary: "机间请求签发 60 秒一次性单点换票（Prod → Dev）",
  description:
    "受 faceBridgeM2mGuard HMAC-SHA256 与 Nonce 防重放保护。严格核验节点一致性并拦截撞上 Dev 原生或异源账号的夺权请求（403 bridge_account_conflict），库内仅存 SHA-256 摘要。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: issueBridgeTicketM2mRequestSchema } },
    },
  },
  responses: {
    201: json(issueBridgeTicketM2mResponseSchema, "已签发的高熵一次性原始票据与过期时刻"),
    ...errors(400, 401, 403, 413, 429, 500),
  },
});

export const forwardBridgeFeedbackM2mRoute = route("public", {
  method: "post",
  path: `${M2M}/feedback`,
  operationId: "forwardBridgeFeedbackM2m",
  summary: "机间汇聚跨面意见提交与追加留言（Prod → Dev）",
  description:
    "受 faceBridgeM2mGuard HMAC-SHA256 与 Nonce 防重放保护。按部分唯一索引幂等写入 Dev 意见池，工程未匹配时利用无外键设计保底写入源端工程 ID 不丢单。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: forwardBridgeFeedbackM2mRequestSchema } },
    },
  },
  responses: {
    200: json(forwardBridgeFeedbackM2mResponseSchema, "对应 Dev 意见单编号与幂等判重标记"),
    ...errors(400, 401, 403, 404, 413, 500),
  },
});

export const writebackBridgeFeedbackM2mRoute = route("public", {
  method: "post",
  path: `${M2M}/feedback-updates`,
  operationId: "writebackBridgeFeedbackM2m",
  summary: "机间回写跨面意见公开处理结论（Dev → Prod）",
  description:
    "受 faceBridgeM2mGuard HMAC-SHA256 与 Nonce 防重放保护。将公开状态、mergeCommit 与公开帖子（answer/notice，严格剥离 internal 备注）幂等回写源 Prod。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: writebackBridgeFeedbackM2mRequestSchema } },
    },
  },
  responses: {
    200: json(writebackBridgeFeedbackM2mResponseSchema, "是否命中并更新源端意见单"),
    ...errors(400, 401, 403, 413, 500),
  },
});

export {
  applyBridgeAiGatewayRouteM2mRoute,
  listBridgeAiGatewayNodesRoute,
  syncBridgeAiGatewayTelemetryM2mRoute,
} from "./routes-gateway.ts";

export const faceBridgeContract = {
  name: "face-bridge",
  routes: [
    getBridgeStatusRoute,
    createBridgeSsoTicketRoute,
    exchangeBridgeSsoTicketRoute,
    listBridgeSyncedUsersRoute,
    listBridgeAiGatewayNodesRoute,
    syncBridgeRosterM2mRoute,
    issueBridgeTicketM2mRoute,
    forwardBridgeFeedbackM2mRoute,
    writebackBridgeFeedbackM2mRoute,
    syncBridgeAiGatewayTelemetryM2mRoute,
    applyBridgeAiGatewayRouteM2mRoute,
  ],
} as const;
