import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { mcpJsonRpcRequestSchema, mcpJsonRpcResponseSchema } from "./schemas.ts";

/**
 * 面向外部自带 AI（BYOA）的统一 MCP JSON-RPC 2.0 反向代理端点路由声明（2026-12-11 T-0127，设计 §4 序号 19 & §5.2）。
 *
 * - 声明为 public（x-auth: "public"，不增顶层 securityScheme，守住全文档唯一 cookieSession）；
 * - 认证、跨工程头校验、256 KiB 无损限体由夹在 accessGuard 与 jsonBodyGuard 之间的 mcpGatewayRpcGuard 执行；
 * - 带 id 的请求返回 200 JSON-RPC 响应包，无 id 的 JSON-RPC Notification 严格返回 202 Accepted 空响应体。
 */

const TAG = ["mcp-gateway-rpc"];

export const callMcpGatewayRpcRoute = route("public", {
  method: "post",
  path: `${API_PREFIX}/mcp-gateway/rpc`,
  operationId: "callMcpGatewayRpc",
  summary: "统一 MCP JSON-RPC 2.0 安全反向代理端点",
  description:
    "持 Authorization: Bearer nxgw_... 工程网关令牌访问绑定工程作用域下的生效 Skills（prompts/*）与远端 HTTP MCP 工具（tools/*），内置代持密钥注入、双向凭据安检与审计留痕。",
  tags: TAG,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: mcpJsonRpcRequestSchema } },
    },
  },
  responses: {
    200: json(mcpJsonRpcResponseSchema, "JSON-RPC 2.0 响应"),
    202: { description: "JSON-RPC 2.0 Notification 已受理（无响应体）" },
    ...errors(400, 401, 403, 413, 429, 500),
  },
});

export const mcpGatewayRpcContract = {
  name: "mcp-gateway-rpc",
  routes: [callMcpGatewayRpcRoute],
} as const;
