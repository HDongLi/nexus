import { ontologyObjectTypeSchema, ontologyToolMutabilitySchema } from "@nexus/ontology";
import { z } from "zod";
import {
  codepointLength,
  DESCRIPTION_MAX_CODEPOINTS,
  hasControlChar,
  normalizeSlug,
  SECRET_VALUE_MAX_CHARS,
  SKILL_CONTENT_MAX_BYTES,
  STDIO_ARGS_MAX,
  TITLE_MAX_CODEPOINTS,
  TOKEN_NAME_MAX_CODEPOINTS,
} from "./rules.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关纯数据 Zod 契约（2026-12-11 T-0127，设计 §4 & §5.2）：
 * - 全部对象 Schema 严格采用 z.strictObject（additionalProperties: false）；
 * - 除一次性令牌签发 201 响应含 secret 外，其余 18 个响应绝不含 secret / secretValue / secretCipher / tokenHash / password；
 * - 零数据库依赖（严守铁律 5）。
 */

const uuid = z.uuid();
const datetime = z.iso.datetime();

export const RATE_LIMIT_PER_MINUTE_MIN = 1;
export const RATE_LIMIT_PER_MINUTE_MAX = 1_000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;

export const slugInputSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((v) => normalizeSlug(v).ok, {
    message:
      "短名 slug 仅允许小写字母、数字、短横线或单下划线（1..40 字符），且禁含连续双下划线 '__'",
  });

export const titleInputSchema = z
  .string()
  .refine((v) => !hasControlChar(v), "标题不得包含控制字符")
  .refine(
    (v) => {
      const len = codepointLength(v.trim());
      return len >= 1 && len <= TITLE_MAX_CODEPOINTS;
    },
    `标题长度须在 1 到 ${String(TITLE_MAX_CODEPOINTS)} 个码点之间`,
  );

export const descriptionInputSchema = z
  .string()
  .refine((v) => !hasControlChar(v), "描述不得包含控制字符")
  .refine(
    (v) => codepointLength(v.trim()) <= DESCRIPTION_MAX_CODEPOINTS,
    `描述至多 ${String(DESCRIPTION_MAX_CODEPOINTS)} 个码点`,
  );

export const skillContentInputSchema = z
  .string()
  .refine((v) => !v.includes("\u0000"), "Skill 正文不得包含空字符")
  .refine((v) => v.trim().length >= 1, "Skill 正文不能为空")
  .refine(
    (v) => Buffer.byteLength(v, "utf8") <= SKILL_CONTENT_MAX_BYTES,
    `Skill 正文不能超过 ${String(SKILL_CONTENT_MAX_BYTES)} 字节`,
  );

export const secretValueInputSchema = z
  .string()
  .max(SECRET_VALUE_MAX_CHARS)
  .refine((v) => !hasControlChar(v), "认证密钥不得包含控制字符");

export const tokenNameInputSchema = z
  .string()
  .refine((v) => !hasControlChar(v), "令牌名称不得包含控制字符")
  .refine(
    (v) => {
      const len = codepointLength(v.trim());
      return len >= 1 && len <= TOKEN_NAME_MAX_CODEPOINTS;
    },
    `令牌名称须在 1 到 ${String(TOKEN_NAME_MAX_CODEPOINTS)} 个码点之间`,
  );

export const skillIdParam = z.strictObject({ skillId: uuid });
export const serverIdParam = z.strictObject({ serverId: uuid });
export const projectIdParam = z.strictObject({ projectId: uuid });
export const projectSkillIdParam = z.strictObject({ projectId: uuid, skillId: uuid });
export const projectServerIdParam = z.strictObject({ projectId: uuid, serverId: uuid });
export const projectTokenIdParam = z.strictObject({ projectId: uuid, tokenId: uuid });

export const targetObjectTypesSchema = z.array(ontologyObjectTypeSchema).max(10);

/** GlobalSkill 严格 11 键（设计 §4 & Wave 7 §5.1）。 */
export const globalSkillSchema = z.strictObject({
  id: uuid,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  contentMarkdown: z.string(),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});

/** GlobalMcpServer 严格 18 键（设计 §4 & Wave 7 §5.1）：仅含 hasSecret 与 secretMask，零明文/零密文。 */
export const globalMcpServerSchema = z.strictObject({
  id: uuid,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  transport: z.enum(["http", "stdio"]),
  url: z.string(),
  authHeaderName: z.string(),
  hasSecret: z.boolean(),
  secretMask: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  envNames: z.array(z.string()),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});

/** ProjectSkill 严格 12 键（设计 §4 & Wave 7 §5.1）。 */
export const projectSkillSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  contentMarkdown: z.string(),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});

/** ProjectMcpServer 严格 16 键（设计 §4 & Wave 7 §5.1）：transport 硬锁死为 "http"，仅含 hasSecret 与 secretMask。 */
export const projectMcpServerSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  transport: z.literal("http"),
  url: z.string(),
  authHeaderName: z.string(),
  hasSecret: z.boolean(),
  secretMask: z.string(),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});

/** McpGatewayToken 严格 10 键（设计 §4）：零 secret / tokenHash。 */
export const mcpGatewayTokenSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  name: z.string(),
  tokenPrefix: z.string(),
  rateLimitPerMinute: z
    .number()
    .int()
    .min(RATE_LIMIT_PER_MINUTE_MIN)
    .max(RATE_LIMIT_PER_MINUTE_MAX),
  expiresAt: datetime.nullable(),
  expired: z.boolean(),
  lastUsedAt: datetime.nullable(),
  createdById: uuid.nullable(),
  createdAt: datetime,
});

export const effectiveSkillSchema = z.strictObject({
  id: uuid,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  contentMarkdown: z.string(),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  sourceScope: z.enum(["global", "project"]),
  overridesGlobal: z.boolean(),
});

export const effectiveMcpServerSchema = z.strictObject({
  id: uuid,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  transport: z.enum(["http", "stdio"]),
  url: z.string(),
  authHeaderName: z.string(),
  hasSecret: z.boolean(),
  secretMask: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  envNames: z.array(z.string()),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  sourceScope: z.enum(["global", "project"]),
  overridesGlobal: z.boolean(),
});

export const effectiveCapabilitiesSchema = z.strictObject({
  skills: z.array(effectiveSkillSchema),
  servers: z.array(effectiveMcpServerSchema),
});

export const createSkillRequest = z.strictObject({
  slug: slugInputSchema,
  title: titleInputSchema,
  description: descriptionInputSchema.optional(),
  contentMarkdown: skillContentInputSchema,
  mutability: ontologyToolMutabilitySchema.optional(),
  targetObjectTypes: targetObjectTypesSchema.optional(),
  enabled: z.boolean().optional(),
});

export const updateSkillRequest = z
  .strictObject({
    slug: slugInputSchema.optional(),
    title: titleInputSchema.optional(),
    description: descriptionInputSchema.optional(),
    contentMarkdown: skillContentInputSchema.optional(),
    mutability: ontologyToolMutabilitySchema.optional(),
    targetObjectTypes: targetObjectTypesSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((val) => val !== undefined), "至少提供一个要修改的字段");

export const createGlobalMcpServerRequest = z.strictObject({
  slug: slugInputSchema,
  title: titleInputSchema,
  description: descriptionInputSchema.optional(),
  transport: z.enum(["http", "stdio"]),
  url: z.string().max(2048).optional(),
  authHeaderName: z.string().max(64).optional(),
  secretValue: secretValueInputSchema.optional(),
  command: z.string().max(1024).optional(),
  args: z.array(z.string().max(1024)).max(STDIO_ARGS_MAX).optional(),
  envNames: z.array(z.string().max(128)).max(STDIO_ARGS_MAX).optional(),
  mutability: ontologyToolMutabilitySchema.optional(),
  targetObjectTypes: targetObjectTypesSchema.optional(),
  enabled: z.boolean().optional(),
});

export const updateGlobalMcpServerRequest = z
  .strictObject({
    slug: slugInputSchema.optional(),
    title: titleInputSchema.optional(),
    description: descriptionInputSchema.optional(),
    transport: z.enum(["http", "stdio"]).optional(),
    url: z.string().max(2048).optional(),
    authHeaderName: z.string().max(64).optional(),
    secretValue: secretValueInputSchema.nullable().optional(),
    command: z.string().max(1024).optional(),
    args: z.array(z.string().max(1024)).max(STDIO_ARGS_MAX).optional(),
    envNames: z.array(z.string().max(128)).max(STDIO_ARGS_MAX).optional(),
    mutability: ontologyToolMutabilitySchema.optional(),
    targetObjectTypes: targetObjectTypesSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((val) => val !== undefined), "至少提供一个要修改的字段");

export const createProjectMcpServerRequest = z.strictObject({
  slug: slugInputSchema,
  title: titleInputSchema,
  description: descriptionInputSchema.optional(),
  transport: z.literal("http").optional(),
  url: z.string().min(1).max(2048),
  authHeaderName: z.string().max(64).optional(),
  secretValue: secretValueInputSchema.optional(),
  mutability: ontologyToolMutabilitySchema.optional(),
  targetObjectTypes: targetObjectTypesSchema.optional(),
  enabled: z.boolean().optional(),
});

export const updateProjectMcpServerRequest = z
  .strictObject({
    slug: slugInputSchema.optional(),
    title: titleInputSchema.optional(),
    description: descriptionInputSchema.optional(),
    transport: z.literal("http").optional(),
    url: z.string().min(1).max(2048).optional(),
    authHeaderName: z.string().max(64).optional(),
    secretValue: secretValueInputSchema.nullable().optional(),
    mutability: ontologyToolMutabilitySchema.optional(),
    targetObjectTypes: targetObjectTypesSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((val) => val !== undefined), "至少提供一个要修改的字段");

export const setProjectBindingsRequest = z.strictObject({
  globalSkillIds: z.array(uuid).max(128),
  globalServerIds: z.array(uuid).max(128),
});

export const createMcpGatewayTokenRequest = z.strictObject({
  name: tokenNameInputSchema,
  rateLimitPerMinute: z
    .number()
    .int()
    .min(RATE_LIMIT_PER_MINUTE_MIN)
    .max(RATE_LIMIT_PER_MINUTE_MAX)
    .optional(),
  expiresAt: datetime.nullable().optional(),
});

export const catalogResponse = z.strictObject({
  skills: z.array(globalSkillSchema),
  servers: z.array(globalMcpServerSchema),
});

export const singleGlobalSkillResponse = z.strictObject({ skill: globalSkillSchema });
export const singleGlobalMcpServerResponse = z.strictObject({ server: globalMcpServerSchema });
export const singleProjectSkillResponse = z.strictObject({ skill: projectSkillSchema });
export const singleProjectMcpServerResponse = z.strictObject({ server: projectMcpServerSchema });

export const projectCapabilitiesResponse = z.strictObject({
  boundGlobalSkillIds: z.array(uuid),
  boundGlobalServerIds: z.array(uuid),
  customSkills: z.array(projectSkillSchema),
  customServers: z.array(projectMcpServerSchema),
  effective: effectiveCapabilitiesSchema,
});

export const listMcpGatewayTokensResponse = z.strictObject({
  tokens: z.array(mcpGatewayTokenSchema),
});

/** 仅签发 201 响应出现一次性 secret 明文（MG-05）。 */
export const issuedMcpGatewayTokenResponse = z.strictObject({
  token: mcpGatewayTokenSchema,
  secret: z.string().min(1),
});

export const okResponse = z.strictObject({ ok: z.literal(true) });

export const mcpJsonRpcIdSchema = z.union([z.string().min(1).max(128), z.number().int()]);

export const mcpJsonRpcRequestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: mcpJsonRpcIdSchema.optional(),
  method: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
});

export const mcpJsonRpcErrorObjectSchema = z.strictObject({
  code: z.number().int(),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const mcpJsonRpcResponseSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().int(), z.null()]),
  result: z.record(z.string(), z.unknown()).optional(),
  error: mcpJsonRpcErrorObjectSchema.optional(),
});

export type GlobalSkillShape = z.output<typeof globalSkillSchema>;
export type GlobalMcpServerShape = z.output<typeof globalMcpServerSchema>;
export type ProjectSkillShape = z.output<typeof projectSkillSchema>;
export type ProjectMcpServerShape = z.output<typeof projectMcpServerSchema>;
export type McpGatewayTokenShape = z.output<typeof mcpGatewayTokenSchema>;
export type EffectiveCapabilitiesShape = z.output<typeof effectiveCapabilitiesSchema>;
export type ProjectCapabilitiesShape = z.output<typeof projectCapabilitiesResponse>;
export type CreateSkillInput = z.output<typeof createSkillRequest>;
export type UpdateSkillInput = z.output<typeof updateSkillRequest>;
export type CreateGlobalMcpServerInput = z.output<typeof createGlobalMcpServerRequest>;
export type UpdateGlobalMcpServerInput = z.output<typeof updateGlobalMcpServerRequest>;
export type CreateProjectMcpServerInput = z.output<typeof createProjectMcpServerRequest>;
export type UpdateProjectMcpServerInput = z.output<typeof updateProjectMcpServerRequest>;
export type SetProjectBindingsInput = z.output<typeof setProjectBindingsRequest>;
export type CreateMcpGatewayTokenInput = z.output<typeof createMcpGatewayTokenRequest>;
export type McpJsonRpcRequest = z.output<typeof mcpJsonRpcRequestSchema>;
export type McpJsonRpcResponse = z.output<typeof mcpJsonRpcResponseSchema>;
