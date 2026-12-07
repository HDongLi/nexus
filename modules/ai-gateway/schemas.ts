import { z } from "zod";
import {
  APP_SLUG_INPUT_RE,
  APP_SLUG_LOWER_RE,
  SLUG_INPUT_RE,
  SLUG_LOWER_RE,
  URL_RULE,
  baseUrlProblem,
  isValidApiKeyEnvVar,
  isValidModelInput,
  isValidName,
  isValidNote,
} from "./url.ts";

/**
 * 管理面严格 Zod 形状（设计 P5「核心 Zod 形状」，GW-02、GW-09..GW-31、GW-49..GW-50，2026-12-06）。
 * 所有管理面对象均为 z.strictObject，拒收未知键（含 apiKey/secret/token/password）与控制字符/NUL。
 */

export const slugSchema = z.string().regex(SLUG_LOWER_RE);
export const slugInputSchema = z
  .string()
  .regex(SLUG_INPUT_RE, "短名只能含字母、数字、短横线或下划线，以字母或数字开头，长度 1–40");

export const appSlugSchema = z.string().regex(APP_SLUG_LOWER_RE);
export const appSlugInputSchema = z
  .string()
  .regex(
    APP_SLUG_INPUT_RE,
    "应用短名只能含字母、数字、短横线或下划线，以字母或数字开头，长度 1–64",
  );

export const capabilitySchema = z.string().regex(SLUG_LOWER_RE);
export const capabilityInputSchema = z
  .string()
  .regex(SLUG_INPUT_RE, "能力名只能含字母、数字、短横线或下划线，以字母或数字开头，长度 1–40");

export const apiKeyEnvVarSchema = z
  .string()
  .refine(
    isValidApiKeyEnvVar,
    "凭据环境变量名须为空（无密钥直连）或以 AI_GATEWAY_KEY_ 开头的大写标识符",
  );

export const modelNameSchema = z
  .string()
  .min(1)
  .max(160)
  .refine((v) => !/[\s\p{Cc}]/u.test(v), "模型名不能含空白或控制字符");

export const modelInputSchema = z
  .string()
  .refine(isValidModelInput, "模型名去空白后须为 1–160 字符且不含空白与控制字符");

export const nameInputSchema = z
  .string()
  .refine(isValidName, "名称去首尾空白后须为 1–64 个字符且不能含控制字符");

export const noteInputSchema = z
  .string()
  .refine(isValidNote, "备注至多 120 个字符且不能含控制字符");

export const baseUrlInputSchema = z
  .string()
  .min(1, URL_RULE)
  .max(2048, "地址超过 2048 个字符")
  .refine((v) => baseUrlProblem(v, 2048) === undefined, URL_RULE);

export const routeParamsSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().min(1).max(1_000_000).optional(),
});

export const aiGatewayConfigSchema = z.strictObject({
  enabled: z.boolean(),
  defaultProviderId: z.uuid().nullable(),
  defaultCapability: capabilitySchema,
  strictModels: z.boolean(),
  updatedAt: z.iso.datetime(),
});

export const updateConfigRequest = z
  .strictObject({
    enabled: z.boolean().optional(),
    defaultProviderId: z.uuid().nullable().optional(),
    defaultCapability: capabilityInputSchema.optional(),
    strictModels: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的配置项");

export const aiGatewayProviderSchema = z.strictObject({
  id: z.uuid(),
  slug: slugSchema,
  name: z.string(),
  baseUrl: z.string(),
  apiKeyEnvVar: apiKeyEnvVarSchema,
  credentialSet: z.boolean(),
  supportsStreamUsage: z.boolean(),
  models: z.array(modelNameSchema),
  isDefault: z.boolean(),
  referencedCapabilities: z.array(capabilitySchema),
  referencedByCount: z.number().int().min(0),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const createProviderRequest = z.strictObject({
  slug: slugInputSchema,
  name: nameInputSchema,
  baseUrl: baseUrlInputSchema,
  apiKeyEnvVar: apiKeyEnvVarSchema.optional(),
  supportsStreamUsage: z.boolean().optional(),
  models: z.array(modelInputSchema).max(500).optional(),
});

export const updateProviderRequest = z
  .strictObject({
    name: nameInputSchema.optional(),
    baseUrl: baseUrlInputSchema.optional(),
    apiKeyEnvVar: apiKeyEnvVarSchema.optional(),
    supportsStreamUsage: z.boolean().optional(),
    models: z.array(modelInputSchema).max(500).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的字段");

export const discoverModelsRequest = z.strictObject({
  providerId: z.uuid().optional(),
  baseUrl: baseUrlInputSchema.optional(),
  apiKeyEnvVar: apiKeyEnvVarSchema.optional(),
});

export const discoverModelsResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    latencyMs: z.number().int().min(0),
    models: z.array(z.string()),
    count: z.number().int().min(0),
  }),
  z.strictObject({
    ok: z.literal(false),
    latencyMs: z.number().int().min(0),
    kind: z.enum([
      "missing_credential",
      "auth_error",
      "not_found",
      "http_error",
      "timeout",
      "unreachable",
      "invalid_response",
    ]),
    status: z.number().int().min(100).max(599).optional(),
    reason: z.string(),
  }),
]);

export const upsertRouteRequest = z.strictObject({
  model: modelInputSchema,
  providerId: z.uuid().nullable().optional(),
  params: routeParamsSchema.optional(),
  note: noteInputSchema.optional(),
});

export const probeRouteRequest = z.strictObject({
  capability: capabilityInputSchema.optional(),
  model: modelInputSchema.optional(),
  providerId: z.uuid().nullable().optional(),
  params: routeParamsSchema.optional(),
});

export const probeRouteResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    latencyMs: z.number().int().min(0),
    model: z.string(),
    responseId: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    latencyMs: z.number().int().min(0),
    kind: z.enum([
      "missing_credential",
      "provider_unconfigured",
      "http_error",
      "timeout",
      "unreachable",
      "invalid_response",
    ]),
    status: z.number().int().min(100).max(599).optional(),
    reason: z.string(),
  }),
]);

export const createAppRequest = z.strictObject({
  appSlug: appSlugInputSchema,
  displayName: nameInputSchema.optional(),
  quotaDaily: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
});

export const updateAppRequest = z
  .strictObject({
    displayName: nameInputSchema.optional(),
    quotaDaily: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的字段");

export const aiGatewayRouteSchema = z.strictObject({
  capability: capabilitySchema,
  model: modelNameSchema,
  providerId: z.uuid().nullable(),
  params: routeParamsSchema,
  note: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const aiGatewayAppSchema = z.strictObject({
  id: z.uuid(),
  appSlug: appSlugSchema,
  displayName: z.string(),
  tokenPrefix: z.string(),
  quotaDaily: z.number().int().min(1).nullable(),
  tokensUsedToday: z.number().int().min(0),
  callsToday: z.number().int().min(0),
  lastUsedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const providerProbeSchema = z.strictObject({
  providerId: z.uuid(),
  slug: slugSchema,
  name: z.string(),
  baseUrl: z.string(),
  status: z.enum(["up", "down", "unconfigured", "unknown"]),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  latencyMs: z.number().int().min(0).nullable(),
  checkedAt: z.string(),
  reason: z.string(),
});

export const aiGatewayHealthSchema = z.strictObject({
  enabled: z.boolean(),
  overall: z.enum(["disabled", "unconfigured", "unknown", "healthy", "degraded", "down"]),
  totalProviders: z.number().int().min(0),
  okProviders: z.number().int().min(0),
  checkedAt: z.string(),
  probes: z.array(providerProbeSchema),
});

export const utcDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式须为 YYYY-MM-DD");

export const usageQuery = z
  .strictObject({
    days: z.coerce.number().int().min(1).max(90).optional(),
    from: utcDaySchema.optional(),
    to: utcDaySchema.optional(),
    appSlug: appSlugInputSchema.optional(),
    capability: capabilityInputSchema.optional(),
  })
  .refine(
    (v) => !(v.days !== undefined && (v.from !== undefined || v.to !== undefined)),
    "days 与 from/to 不可混传",
  )
  .refine((v) => (v.from === undefined) === (v.to === undefined), "from 与 to 须成对提供");

export const usageSummarySchema = z.strictObject({
  since: utcDaySchema,
  until: utcDaySchema,
  days: z.number().int().min(1).max(90),
  summary: z.strictObject({
    totalCalls: z.number().int().min(0),
    errorCalls: z.number().int().min(0),
    promptTokens: z.number().int().min(0),
    completionTokens: z.number().int().min(0),
    totalTokens: z.number().int().min(0),
    uncountedStreamCalls: z.number().int().min(0),
  }),
  byAppDay: z.array(
    z.strictObject({
      appSlug: z.string(),
      day: utcDaySchema,
      calls: z.number().int().min(0),
      errorCalls: z.number().int().min(0),
      promptTokens: z.number().int().min(0),
      completionTokens: z.number().int().min(0),
      totalTokens: z.number().int().min(0),
    }),
  ),
});

export const usageRecordsQuery = z.strictObject({
  beforeId: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  appSlug: appSlugInputSchema.optional(),
  capability: capabilityInputSchema.optional(),
  outcome: z.enum(["ok", "error"]).optional(),
});

export const usageRecordSchema = z.strictObject({
  id: z.number().int().min(1),
  occurredAt: z.iso.datetime(),
  usageDay: utcDaySchema,
  appSlug: z.string(),
  path: z.string(),
  capability: z.string(),
  model: z.string(),
  providerSlug: z.string(),
  stream: z.boolean(),
  status: z.number().int().min(100).max(599),
  latencyMs: z.number().int().min(0),
  promptTokens: z.number().int().min(0),
  completionTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  usageSource: z.enum(["upstream_body", "upstream_stream", "unavailable"]),
  note: z.string(),
  requestId: z.string(),
});

export const usageRecordsPageSchema = z.strictObject({
  records: z.array(usageRecordSchema),
  nextBeforeId: z.number().int().min(1).nullable(),
  hasMore: z.boolean(),
});

export const providerIdParam = z.strictObject({ providerId: z.uuid() });
export const appIdParam = z.strictObject({ appId: z.uuid() });
export const capabilityParam = z.strictObject({ capability: capabilityInputSchema });
export const okResponseSchema = z.strictObject({ ok: z.literal(true) });

export type RouteParamsShape = z.output<typeof routeParamsSchema>;
export type AiGatewayConfigShape = z.output<typeof aiGatewayConfigSchema>;
export type UpdateConfigPatch = z.output<typeof updateConfigRequest>;
export type AiGatewayProviderShape = z.output<typeof aiGatewayProviderSchema>;
export type CreateProviderInput = z.output<typeof createProviderRequest>;
export type UpdateProviderPatch = z.output<typeof updateProviderRequest>;
export type DiscoverModelsInput = z.output<typeof discoverModelsRequest>;
export type DiscoverModelsResult = z.output<typeof discoverModelsResponse>;
export type UpsertRouteInput = z.output<typeof upsertRouteRequest>;
export type ProbeRouteInput = z.output<typeof probeRouteRequest>;
export type ProbeRouteResult = z.output<typeof probeRouteResponse>;
export type AiGatewayRouteShape = z.output<typeof aiGatewayRouteSchema>;
export type CreateAppInput = z.output<typeof createAppRequest>;
export type UpdateAppPatch = z.output<typeof updateAppRequest>;
export type AiGatewayAppShape = z.output<typeof aiGatewayAppSchema>;
export type ProviderProbeShape = z.output<typeof providerProbeSchema>;
export type AiGatewayHealthShape = z.output<typeof aiGatewayHealthSchema>;
export type UsageQueryInput = z.output<typeof usageQuery>;
export type UsageSummaryShape = z.output<typeof usageSummarySchema>;
export type UsageRecordsQueryInput = z.output<typeof usageRecordsQuery>;
export type UsageRecordShape = z.output<typeof usageRecordSchema>;
export type UsageRecordsPageShape = z.output<typeof usageRecordsPageSchema>;
