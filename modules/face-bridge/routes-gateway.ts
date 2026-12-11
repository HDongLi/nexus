import { API_PREFIX, errors, json, route } from "@nexus/http-kit";
import { z } from "zod";
import { bridgeNodeIdSchema } from "./schemas.ts";

/**
 * 跨面 AI 网关遥测同步与模型路由签名下发 3 条路由与纯数据 Schema（2026-12-10 T-0121，设计 3B §4.3）。
 * 严守 face-bridge-contract.test.ts 零敏感字段名红线：模型输出上限统一采用 params.{temperature, topP, maxOutput}，
 * 零出现含 password/salt/hash/secret/token/key/verifier/pwv 的字段名。
 */

const BASE = `${API_PREFIX}/bridge`;
const M2M = `${BASE}/m2m`;
const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const count = z.number().int().min(0);

export const bridgeGatewayOverallHealthSchema = z.enum([
  "disabled",
  "unconfigured",
  "unknown",
  "healthy",
  "degraded",
  "down",
]);
export type BridgeGatewayOverallHealth = z.output<typeof bridgeGatewayOverallHealthSchema>;

export const bridgeGatewayRouteParamsSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxOutput: z.number().int().min(1).max(1_000_000).optional(),
});
export type BridgeGatewayRouteParams = z.output<typeof bridgeGatewayRouteParamsSchema>;

export const bridgeGatewayProviderItemSchema = z.strictObject({
  id: uuid,
  slug: z.string().min(1).max(40),
  name: z.string().min(1).max(64),
  models: z.array(z.string().min(1).max(160)).max(500),
});
export type BridgeGatewayProviderItem = z.output<typeof bridgeGatewayProviderItemSchema>;

export const bridgeGatewayRouteItemSchema = z.strictObject({
  capability: z.string().min(1).max(40),
  model: z.string().min(1).max(160),
  providerId: uuid.nullable(),
  providerSlug: z.string().min(1).max(40).nullable(),
  params: bridgeGatewayRouteParamsSchema,
  note: z.string().max(120),
  updatedAt: datetime,
});
export type BridgeGatewayRouteItem = z.output<typeof bridgeGatewayRouteItemSchema>;

export const syncBridgeAiGatewayTelemetryM2mRequestSchema = z.strictObject({
  sourceNode: bridgeNodeIdSchema,
  overallHealth: bridgeGatewayOverallHealthSchema,
  okProviders: count,
  totalProviders: count,
  defaultCapability: z.string().min(1).max(40),
  strictModels: z.boolean(),
  providers: z.array(bridgeGatewayProviderItemSchema).max(200),
  routes: z.array(bridgeGatewayRouteItemSchema).max(200),
  observedAt: datetime,
});
export type SyncBridgeAiGatewayTelemetryM2mInput = z.output<
  typeof syncBridgeAiGatewayTelemetryM2mRequestSchema
>;

export const syncBridgeAiGatewayTelemetryM2mResponseSchema = z.strictObject({
  synced: z.literal(true),
});

export const applyBridgeAiGatewayRouteM2mRequestSchema = z.strictObject({
  approvalId: uuid,
  actorId: uuid,
  capability: z.string().min(1).max(40),
  providerId: uuid.nullable(),
  providerSlug: z.string().min(1).max(40).nullable().optional(),
  model: z.string().min(1).max(160),
  params: bridgeGatewayRouteParamsSchema.optional(),
  note: z.string().max(120),
});
export type ApplyBridgeAiGatewayRouteM2mInput = z.output<
  typeof applyBridgeAiGatewayRouteM2mRequestSchema
>;

export const applyBridgeAiGatewayRouteM2mResponseSchema = z.strictObject({
  applied: z.literal(true),
  nodeId: z.string().min(1),
  route: bridgeGatewayRouteItemSchema,
});

export const bridgeGatewayNodeSnapshotSchema = z.strictObject({
  nodeId: z.string().min(1),
  overallHealth: bridgeGatewayOverallHealthSchema,
  okProviders: count,
  totalProviders: count,
  defaultCapability: z.string().min(1).max(40),
  strictModels: z.boolean(),
  providers: z.array(bridgeGatewayProviderItemSchema),
  routes: z.array(bridgeGatewayRouteItemSchema),
  observedAt: datetime,
  syncedAt: datetime,
});
export type BridgeGatewayNodeSnapshotView = z.output<typeof bridgeGatewayNodeSnapshotSchema>;

export const listBridgeAiGatewayNodesResponseSchema = z.strictObject({
  nodes: z.array(bridgeGatewayNodeSnapshotSchema),
});

export const syncBridgeAiGatewayTelemetryM2mRoute = route("public", {
  method: "post",
  path: `${M2M}/ai-gateway-telemetry`,
  operationId: "syncBridgeAiGatewayTelemetryM2m",
  summary: "机间同步生产节点 AI 网关健康与路由脱敏快照（Prod → Dev）",
  description:
    "受 faceBridgeM2mGuard HMAC-SHA256 与 Nonce 防重放保护。幂等写入 face_bridge_gateway_snapshots，健康跃迁时同事务发出 face-bridge.gateway.health-changed。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: syncBridgeAiGatewayTelemetryM2mRequestSchema } },
    },
  },
  responses: {
    200: json(syncBridgeAiGatewayTelemetryM2mResponseSchema, "遥测快照同步完成"),
    ...errors(400, 401, 403, 413, 500),
  },
});

export const applyBridgeAiGatewayRouteM2mRoute = route("public", {
  method: "post",
  path: `${M2M}/ai-gateway-routes`,
  operationId: "applyBridgeAiGatewayRouteM2m",
  summary: "机间下发已获系统管理员批准的模型路由表变更（Dev → Prod）",
  description:
    "受 faceBridgeM2mGuard HMAC-SHA256 与 Nonce 防重放保护，强制核验来源节点为 dev。在 Prod 直调 aiGateway.service.upsertRoute 即时生效并回传遥测。",
  tags: ["face-bridge"],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: applyBridgeAiGatewayRouteM2mRequestSchema } },
    },
  },
  responses: {
    200: json(applyBridgeAiGatewayRouteM2mResponseSchema, "目标节点模型路由已生效"),
    ...errors(400, 401, 403, 404, 413, 422, 500),
  },
});

export const listBridgeAiGatewayNodesRoute = route("admin", {
  method: "get",
  path: `${BASE}/ai-gateway-nodes`,
  operationId: "listBridgeAiGatewayNodes",
  summary: "查询已同步生产节点（及一体模式本机）AI 网关健康与路由快照",
  description:
    "系统管理员专用：返回各节点网关整体健康、在册供应商模型清单与当前能力路由快照，供控制芯核拟定路由切换确认单。",
  tags: ["face-bridge"],
  responses: {
    200: json(listBridgeAiGatewayNodesResponseSchema, "各节点 AI 网关快照清单"),
    ...errors(401, 403, 500),
  },
});
