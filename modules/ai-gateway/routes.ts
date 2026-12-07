import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import {
  aiGatewayAppSchema,
  aiGatewayConfigSchema,
  aiGatewayHealthSchema,
  aiGatewayProviderSchema,
  aiGatewayRouteSchema,
  appIdParam,
  capabilityParam,
  capabilitySchema,
  createAppRequest,
  createProviderRequest,
  discoverModelsRequest,
  discoverModelsResponse,
  okResponseSchema,
  probeRouteRequest,
  probeRouteResponse,
  providerIdParam,
  updateAppRequest,
  updateConfigRequest,
  updateProviderRequest,
  upsertRouteRequest,
  usageQuery,
  usageRecordsPageSchema,
  usageRecordsQuery,
  usageSummarySchema,
} from "./schemas.ts";

/**
 * AI 网关管理面 19 条路由声明（GW-01、设计 P5「路由清单」，2026-12-06）。
 * 纯数据声明（铁律 5）：只依赖 @nexus/http-kit、zod 与 schemas.ts，生成契约时不起数据库。
 * 全部标注 admin，由访问闸在进入处理函数前执行会话 Cookie + 管理员鉴权（GW-04）。
 */

const BASE = `${API_PREFIX}/ai-gateway`;
const TAG = ["ai-gateway"];

export const getAiGatewayConfigRoute = route("admin", {
  method: "get",
  path: `${BASE}/config`,
  operationId: "getAiGatewayConfig",
  summary: "读取 AI 网关总配置",
  description:
    "返回平台总开关、缺省供应商编号、缺省能力名与严格模式标志；不含任何密钥或服务器路径。",
  tags: TAG,
  responses: {
    200: json(z.strictObject({ config: aiGatewayConfigSchema }), "当前总配置"),
    ...errors(401, 403, 500),
  },
});

export const updateAiGatewayConfigRoute = route("admin", {
  method: "patch",
  path: `${BASE}/config`,
  operationId: "updateAiGatewayConfig",
  summary: "局部更新 AI 网关总配置",
  description: "单事务行锁原子合并携带字段；值真变了才写库并发事件，无变化回 200 且不发事件。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: updateConfigRequest } } },
  },
  responses: {
    200: json(z.strictObject({ config: aiGatewayConfigSchema }), "更新后的总配置"),
    ...errors(400, 401, 403, 500),
  },
});

export const listAiGatewayProvidersRoute = route("admin", {
  method: "get",
  path: `${BASE}/providers`,
  operationId: "listAiGatewayProviders",
  summary: "上游供应商清单",
  description:
    "按创建时间升序返回全部上游供应商，附带缺省标记、路由引用状态与实时环境变量凭据状态。",
  tags: TAG,
  responses: {
    200: json(z.strictObject({ providers: z.array(aiGatewayProviderSchema) }), "供应商清单"),
    ...errors(401, 403, 500),
  },
});

export const createAiGatewayProviderRoute = route("admin", {
  method: "post",
  path: `${BASE}/providers`,
  operationId: "createAiGatewayProvider",
  summary: "新建上游供应商",
  description: "凭据只接受环境变量名（AI_GATEWAY_KEY_* 或空串），拒收明文密钥。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: createProviderRequest } } },
  },
  responses: {
    201: json(z.strictObject({ provider: aiGatewayProviderSchema }), "新建成功"),
    ...errors(400, 401, 403, 409, 500),
  },
});

export const discoverAiGatewayProviderModelsRoute = route("admin", {
  method: "post",
  path: `${BASE}/providers/discover-models`,
  operationId: "discoverAiGatewayProviderModels",
  summary: "按表单现值拉取上游模型清单",
  description:
    "优先取请求体地址与环境变量名，否则回落已存供应商；兼容 OpenAI/Ollama/裸数组，非 2xx 回 200 ok=false。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: discoverModelsRequest } } },
  },
  responses: {
    200: json(discoverModelsResponse, "拉取结果"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const updateAiGatewayProviderRoute = route("admin", {
  method: "patch",
  path: `${BASE}/providers/{providerId}`,
  operationId: "updateAiGatewayProvider",
  summary: "局部更新上游供应商",
  description: "更新非空模型清单时会核对现有路由目录一致性，冲突回 409。",
  tags: TAG,
  request: {
    params: providerIdParam,
    body: { required: true, content: { "application/json": { schema: updateProviderRequest } } },
  },
  responses: {
    200: json(z.strictObject({ provider: aiGatewayProviderSchema }), "更新后的供应商"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const deleteAiGatewayProviderRoute = route("admin", {
  method: "delete",
  path: `${BASE}/providers/{providerId}`,
  operationId: "deleteAiGatewayProvider",
  summary: "删除上游供应商",
  description: "仍被路由引用或设为缺省供应商时回 409，不悄悄改道。",
  tags: TAG,
  request: { params: providerIdParam },
  responses: {
    200: json(okResponseSchema, "删除成功"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const listAiGatewayRoutesRoute = route("admin", {
  method: "get",
  path: `${BASE}/routes`,
  operationId: "listAiGatewayRoutes",
  summary: "能力路由表",
  description: "按能力名升序返回已配置路由及当前缺省能力与严格模式标志。",
  tags: TAG,
  responses: {
    200: json(
      z.strictObject({
        routes: z.array(aiGatewayRouteSchema),
        defaultCapability: capabilitySchema,
        strictModels: z.boolean(),
      }),
      "能力路由列表",
    ),
    ...errors(401, 403, 500),
  },
});

export const probeAiGatewayRouteRoute = route("admin", {
  method: "post",
  path: `${BASE}/routes/probe`,
  operationId: "probeAiGatewayRoute",
  summary: "单令牌连通探针（表单现值）",
  description: "按表单现值向上游发送 max_tokens=1 的最小对话探针，不计入应用用量账本。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: probeRouteRequest } } },
  },
  responses: {
    200: json(probeRouteResponse, "探测结果"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const upsertAiGatewayRouteRoute = route("admin", {
  method: "put",
  path: `${BASE}/routes/{capability}`,
  operationId: "upsertAiGatewayRoute",
  summary: "保存能力路由",
  description:
    "幂等创建或更新单条能力路由，执行目标供应商目录权威校验并在空表首条写入时自动对准缺省能力。",
  tags: TAG,
  request: {
    params: capabilityParam,
    body: { required: true, content: { "application/json": { schema: upsertRouteRequest } } },
  },
  responses: {
    200: json(z.strictObject({ route: aiGatewayRouteSchema }), "保存后的路由"),
    ...errors(400, 401, 403, 500),
  },
});

export const deleteAiGatewayRouteRoute = route("admin", {
  method: "delete",
  path: `${BASE}/routes/{capability}`,
  operationId: "deleteAiGatewayRoute",
  summary: "删除能力路由",
  description: "表中仍有其他路由时不可直接删除当前缺省能力（回 409）。",
  tags: TAG,
  request: { params: capabilityParam },
  responses: {
    200: json(okResponseSchema, "删除成功"),
    ...errors(400, 401, 403, 404, 409, 500),
  },
});

export const listAiGatewayAppsRoute = route("admin", {
  method: "get",
  path: `${BASE}/apps`,
  operationId: "listAiGatewayApps",
  summary: "已登记应用与今日用量清单",
  description: "返回所有应用元数据、掩码前缀、日配额与当日 UTC 用量，不返回明文令牌。",
  tags: TAG,
  responses: {
    200: json(z.strictObject({ apps: z.array(aiGatewayAppSchema) }), "应用清单"),
    ...errors(401, 403, 500),
  },
});

export const createAiGatewayAppRoute = route("admin", {
  method: "post",
  path: `${BASE}/apps`,
  operationId: "createAiGatewayApp",
  summary: "登记应用并签发令牌",
  description: "完整明文令牌仅在本次 201 响应中返回一次，库内仅存 SHA-256 散列与前 12 位前缀。",
  tags: TAG,
  request: {
    body: { required: true, content: { "application/json": { schema: createAppRequest } } },
  },
  responses: {
    201: json(z.strictObject({ app: aiGatewayAppSchema, token: z.string() }), "签发成功"),
    ...errors(400, 401, 403, 409, 500),
  },
});

export const updateAiGatewayAppRoute = route("admin", {
  method: "patch",
  path: `${BASE}/apps/{appId}`,
  operationId: "updateAiGatewayApp",
  summary: "更新应用名称或日配额",
  description: "按应用行级原子更新 displayName 或 quotaDaily，互不影响。",
  tags: TAG,
  request: {
    params: appIdParam,
    body: { required: true, content: { "application/json": { schema: updateAppRequest } } },
  },
  responses: {
    200: json(z.strictObject({ app: aiGatewayAppSchema }), "更新后的应用"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const rotateAiGatewayAppTokenRoute = route("admin", {
  method: "post",
  path: `${BASE}/apps/{appId}/rotate`,
  operationId: "rotateAiGatewayAppToken",
  summary: "轮换应用令牌",
  description: "签发新令牌并立即作废旧令牌，仅本次 200 返回新明文；日配额与历史用量不变。",
  tags: TAG,
  request: { params: appIdParam },
  responses: {
    200: json(z.strictObject({ app: aiGatewayAppSchema, token: z.string() }), "轮换成功"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const revokeAiGatewayAppRoute = route("admin", {
  method: "delete",
  path: `${BASE}/apps/{appId}`,
  operationId: "revokeAiGatewayApp",
  summary: "吊销应用令牌",
  description: "立即删除应用令牌记录，历史用量账本保留并可继续查询。",
  tags: TAG,
  request: { params: appIdParam },
  responses: {
    200: json(okResponseSchema, "吊销成功"),
    ...errors(400, 401, 403, 404, 500),
  },
});

export const getAiGatewayUsageRoute = route("admin", {
  method: "get",
  path: `${BASE}/usage`,
  operationId: "getAiGatewayUsage",
  summary: "按应用与日期聚合用量",
  description: "支持 days 或成对 from/to（UTC YYYY-MM-DD，至多 90 天）及 appSlug/capability 过滤。",
  tags: TAG,
  request: { query: usageQuery },
  responses: {
    200: json(usageSummarySchema, "用量汇总与按应用×日矩阵"),
    ...errors(400, 401, 403, 500),
  },
});

export const listAiGatewayUsageRecordsRoute = route("admin", {
  method: "get",
  path: `${BASE}/usage/records`,
  operationId: "listAiGatewayUsageRecords",
  summary: "分页查询近期调用明细",
  description: "按 id 降序游标翻页，支持 appSlug、capability 与 outcome 过滤。",
  tags: TAG,
  request: { query: usageRecordsQuery },
  responses: {
    200: json(usageRecordsPageSchema, "调用明细页"),
    ...errors(400, 401, 403, 500),
  },
});

export const getAiGatewayHealthRoute = route("admin", {
  method: "get",
  path: `${BASE}/health`,
  operationId: "getAiGatewayHealth",
  summary: "读取网关后台巡检健康快照",
  description: "只读进程内缓存快照，绝不在请求路径发起上游网络探测。",
  tags: TAG,
  responses: {
    200: json(z.strictObject({ health: aiGatewayHealthSchema }), "当前健康快照"),
    ...errors(401, 403, 500),
  },
});

export const aiGatewayContract = {
  name: "ai-gateway",
  routes: [
    getAiGatewayConfigRoute,
    updateAiGatewayConfigRoute,
    listAiGatewayProvidersRoute,
    createAiGatewayProviderRoute,
    discoverAiGatewayProviderModelsRoute,
    updateAiGatewayProviderRoute,
    deleteAiGatewayProviderRoute,
    listAiGatewayRoutesRoute,
    probeAiGatewayRouteRoute,
    upsertAiGatewayRouteRoute,
    deleteAiGatewayRouteRoute,
    listAiGatewayAppsRoute,
    createAiGatewayAppRoute,
    updateAiGatewayAppRoute,
    rotateAiGatewayAppTokenRoute,
    revokeAiGatewayAppRoute,
    getAiGatewayUsageRoute,
    listAiGatewayUsageRecordsRoute,
    getAiGatewayHealthRoute,
  ],
} as const;
