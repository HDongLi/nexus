import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import { capabilitiesSchema, relayBodySchema, relayModelsSchema } from "./schemas-relay.ts";

/**
 * AI 网关应用侧 6 条路由声明（GW-01、GW-32..GW-40，设计 P5「应用侧数据面」，2026-12-06）。
 * 纯数据声明（铁律 5）：只依赖 @nexus/http-kit、zod 与 schemas-relay.ts。
 * 访问级别声明为 public（不走管理面 Cookie 鉴权），由挂在 accessGuard 与 jsonBodyGuard 之间的
 * aiGatewayRelayGuard 强制校验 Authorization: Bearer 应用令牌并做无损请求体上限保护。
 */

const BASE = `${API_PREFIX}/ai-gateway`;
const TAG = ["ai-gateway-relay"];

const jsonOrSseResponse = {
  description: "上游模型响应（JSON 或 SSE 流式 text/event-stream）",
  content: {
    "application/json": { schema: z.record(z.string(), z.unknown()) },
    "text/event-stream": { schema: z.string() },
  },
};

const relayErrors = errors(400, 401, 403, 413, 429, 502, 503, 504, 500);

export const getAiGatewayCapabilitiesRoute = route("public", {
  method: "get",
  path: `${BASE}/capabilities`,
  operationId: "getAiGatewayCapabilities",
  summary: "应用侧只读能力清单",
  description:
    "持有效应用 Bearer 令牌读取平台可用能力名与配置，绝不暴露上游地址、环境变量名或密钥。",
  tags: TAG,
  responses: {
    200: json(capabilitiesSchema, "能力清单"),
    ...errors(401, 500),
  },
});

export const relayAiGatewayModelsRoute = route("public", {
  method: "get",
  path: `${BASE}/relay/models`,
  operationId: "relayAiGatewayModels",
  summary: "OpenAI 兼容模型清单中继",
  description: "路由表非空时返回平台合成的能力名列表；路由表为空时透传至缺省上游供应商。",
  tags: TAG,
  responses: {
    200: json(relayModelsSchema, "OpenAI 模型列表"),
    ...errors(401, 502, 503, 504, 500),
  },
});

export const relayAiGatewayChatCompletionsRoute = route("public", {
  method: "post",
  path: `${BASE}/relay/chat/completions`,
  operationId: "relayAiGatewayChatCompletions",
  summary: "OpenAI 兼容对话补全中继",
  description:
    "按能力路由改写 model 并补缺默认参数，支持非流式 JSON 与零缓冲 SSE 流式透传与真实用量记账。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: relayBodySchema } } },
  },
  responses: {
    200: jsonOrSseResponse,
    ...relayErrors,
  },
});

export const relayAiGatewayEmbeddingsRoute = route("public", {
  method: "post",
  path: `${BASE}/relay/embeddings`,
  operationId: "relayAiGatewayEmbeddings",
  summary: "OpenAI 兼容向量嵌入中继",
  description: "按能力路由改写 model 后直连上游 /embeddings 并记账。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: relayBodySchema } } },
  },
  responses: {
    200: json(z.record(z.string(), z.unknown()), "上游向量响应"),
    ...relayErrors,
  },
});

export const relayAiGatewayCompletionsRoute = route("public", {
  method: "post",
  path: `${BASE}/relay/completions`,
  operationId: "relayAiGatewayCompletions",
  summary: "OpenAI 兼容文本补全中继",
  description: "按能力路由改写 model 并补缺默认参数，支持非流式 JSON 与 SSE 流式透传与用量记账。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: relayBodySchema } } },
  },
  responses: {
    200: jsonOrSseResponse,
    ...relayErrors,
  },
});

export const relayAiGatewayResponsesRoute = route("public", {
  method: "post",
  path: `${BASE}/relay/responses`,
  operationId: "relayAiGatewayResponses",
  summary: "OpenAI 兼容 Responses API 中继",
  description:
    "按能力路由改写 model 并补缺默认参数，支持非流式 JSON 与 SSE response.completed 用量捕获。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: relayBodySchema } } },
  },
  responses: {
    200: jsonOrSseResponse,
    ...relayErrors,
  },
});

export const aiGatewayRelayContract = {
  name: "ai-gateway-relay",
  routes: [
    getAiGatewayCapabilitiesRoute,
    relayAiGatewayModelsRoute,
    relayAiGatewayChatCompletionsRoute,
    relayAiGatewayEmbeddingsRoute,
    relayAiGatewayCompletionsRoute,
    relayAiGatewayResponsesRoute,
  ],
} as const;
