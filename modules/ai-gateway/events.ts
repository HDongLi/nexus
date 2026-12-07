import { z } from "zod";
import { API_KEY_ENV_VAR_RE, APP_SLUG_LOWER_RE, SLUG_LOWER_RE } from "./url.ts";

/**
 * AI 网关 12 类 EventLog 事件定义（规格事件总表，GW-46、GW-47、GW-48，2026-12-06）。
 * 所有事件 source = "ai-gateway"，payload 均为 z.strictObject，发出前经 parseEventPayload 严格校验，
 * 杜绝密钥、令牌明文、提示词/回复正文或服务器路径混入事件表。
 */

export const CONFIG_UPDATED = "ai-gateway.config.updated" as const;
export const PROVIDER_CREATED = "ai-gateway.provider.created" as const;
export const PROVIDER_UPDATED = "ai-gateway.provider.updated" as const;
export const PROVIDER_DELETED = "ai-gateway.provider.deleted" as const;
export const ROUTE_UPSERTED = "ai-gateway.route.upserted" as const;
export const ROUTE_DELETED = "ai-gateway.route.deleted" as const;
export const APP_CREATED = "ai-gateway.app.created" as const;
export const APP_UPDATED = "ai-gateway.app.updated" as const;
export const APP_TOKEN_ROTATED = "ai-gateway.app.token.rotated" as const;
export const APP_REVOKED = "ai-gateway.app.revoked" as const;
export const RELAY_COMPLETED = "ai-gateway.relay.completed" as const;
export const HEALTH_CHANGED = "ai-gateway.health.changed" as const;

export const AI_GATEWAY_EVENT_NAMES = [
  CONFIG_UPDATED,
  PROVIDER_CREATED,
  PROVIDER_UPDATED,
  PROVIDER_DELETED,
  ROUTE_UPSERTED,
  ROUTE_DELETED,
  APP_CREATED,
  APP_UPDATED,
  APP_TOKEN_ROTATED,
  APP_REVOKED,
  RELAY_COMPLETED,
  HEALTH_CHANGED,
] as const;

export type AiGatewayEventName = (typeof AI_GATEWAY_EVENT_NAMES)[number];

const uuid = z.uuid();
const slug = z.string().regex(SLUG_LOWER_RE);
const appSlug = z.string().regex(APP_SLUG_LOWER_RE);
const capability = z.string().regex(SLUG_LOWER_RE);
const apiKeyEnvVar = z.string().refine((v) => v === "" || API_KEY_ENV_VAR_RE.test(v));

const boolChange = z.strictObject({ from: z.boolean(), to: z.boolean() });
const stringChange = z.strictObject({ from: z.string(), to: z.string() });
const nullableUuidChange = z.strictObject({ from: uuid.nullable(), to: uuid.nullable() });
const nullableQuotaChange = z.strictObject({
  from: z.number().int().min(1).nullable(),
  to: z.number().int().min(1).nullable(),
});
const modelsChange = z.strictObject({
  from: z.array(z.string()),
  to: z.array(z.string()),
});

export const routeParamsEventSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().min(1).max(1_000_000).optional(),
});

export const configChangesSchema = z
  .strictObject({
    enabled: boolChange.optional(),
    defaultProviderId: nullableUuidChange.optional(),
    defaultCapability: z.strictObject({ from: capability, to: capability }).optional(),
    strictModels: boolChange.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "changes 至少包含一项改动");

export const providerChangesSchema = z
  .strictObject({
    name: stringChange.optional(),
    baseUrl: stringChange.optional(),
    apiKeyEnvVar: z.strictObject({ from: apiKeyEnvVar, to: apiKeyEnvVar }).optional(),
    supportsStreamUsage: boolChange.optional(),
    models: modelsChange.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "changes 至少包含一项改动");

export const appChangesSchema = z
  .strictObject({
    displayName: stringChange.optional(),
    quotaDaily: nullableQuotaChange.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "changes 至少包含一项改动");

export const overallHealthValues = [
  "disabled",
  "unconfigured",
  "unknown",
  "healthy",
  "degraded",
  "down",
] as const;

export const usageSourceValues = ["upstream_body", "upstream_stream", "unavailable"] as const;

export const configUpdatedPayload = z.strictObject({
  actorId: uuid,
  changes: configChangesSchema,
});

export const providerCreatedPayload = z.strictObject({
  actorId: uuid,
  slug,
  name: z.string().min(1),
  baseUrl: z.string().min(1),
  apiKeyEnvVar,
  supportsStreamUsage: z.boolean(),
  modelCount: z.number().int().min(0),
});

export const providerUpdatedPayload = z.strictObject({
  actorId: uuid,
  slug,
  changes: providerChangesSchema,
});

export const providerDeletedPayload = z.strictObject({
  actorId: uuid,
  slug,
});

export const routeUpsertedPayload = z.strictObject({
  actorId: uuid,
  created: z.boolean(),
  model: z.string().min(1),
  providerId: uuid.nullable(),
  params: routeParamsEventSchema,
});

export const routeDeletedPayload = z.strictObject({
  actorId: uuid,
  capability,
});

export const appCreatedPayload = z.strictObject({
  actorId: uuid,
  appSlug,
  tokenPrefix: z.string().min(1).max(16),
  quotaDaily: z.number().int().min(1).nullable(),
});

export const appUpdatedPayload = z.strictObject({
  actorId: uuid,
  appSlug,
  changes: appChangesSchema,
});

export const appTokenRotatedPayload = z.strictObject({
  actorId: uuid,
  appSlug,
  tokenPrefix: z.string().min(1).max(16),
});

export const appRevokedPayload = z.strictObject({
  actorId: uuid,
  appSlug,
});

export const relayCompletedPayload = z.strictObject({
  recordId: z.number().int().min(1),
  path: z.string().min(1),
  capability: z.string(),
  model: z.string(),
  providerSlug: z.string(),
  stream: z.boolean(),
  status: z.number().int().min(100).max(599),
  latencyMs: z.number().int().min(0),
  promptTokens: z.number().int().min(0),
  completionTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  usageSource: z.enum(usageSourceValues),
  note: z.string().max(120),
});

export const healthChangedPayload = z.strictObject({
  from: z.enum(overallHealthValues),
  to: z.enum(overallHealthValues),
  okProviders: z.number().int().min(0),
  totalProviders: z.number().int().min(0),
});

export const payloadSchemas: Record<AiGatewayEventName, z.ZodType> = {
  [CONFIG_UPDATED]: configUpdatedPayload,
  [PROVIDER_CREATED]: providerCreatedPayload,
  [PROVIDER_UPDATED]: providerUpdatedPayload,
  [PROVIDER_DELETED]: providerDeletedPayload,
  [ROUTE_UPSERTED]: routeUpsertedPayload,
  [ROUTE_DELETED]: routeDeletedPayload,
  [APP_CREATED]: appCreatedPayload,
  [APP_UPDATED]: appUpdatedPayload,
  [APP_TOKEN_ROTATED]: appTokenRotatedPayload,
  [APP_REVOKED]: appRevokedPayload,
  [RELAY_COMPLETED]: relayCompletedPayload,
  [HEALTH_CHANGED]: healthChangedPayload,
};

/** 校验指定事件的 payload，不合规立刻抛出，防止敏感字段混入事件表。 */
export function parseEventPayload(type: AiGatewayEventName, payload: unknown): unknown {
  const schema = payloadSchemas[type];
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `事件 ${type} 的 payload 不合形状：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

export type ConfigChanges = z.output<typeof configChangesSchema>;
export type ProviderChanges = z.output<typeof providerChangesSchema>;
export type AppChanges = z.output<typeof appChangesSchema>;
export type OverallHealthStatus = (typeof overallHealthValues)[number];
export type UsageSource = (typeof usageSourceValues)[number];
export type RelayCompletedPayload = z.output<typeof relayCompletedPayload>;
export type HealthChangedPayload = z.output<typeof healthChangedPayload>;
