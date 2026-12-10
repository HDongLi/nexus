import { z } from "zod";
import {
  ASSISTANT_ADAPTERS,
  ASSISTANT_MCP_SERVERS_MAX,
  ASSISTANT_SKILLS_MAX,
  CONTROL_CHARS,
  ENV_NAME_PATTERN,
  MCP_ARGS_MAX,
  MCP_CMD_ARG_MAX_CHARS,
  TASK_NAME_PATTERN,
  TASK_NAME_RULE,
} from "./assistant-rules.ts";

/**
 * 助手管理纯数据 Schema（2026-12-10 T-0113 设计 1A §5.1 从 schemas.ts 拆出）：
 * 仅依赖 zod 与 assistant-rules.ts，零数据库依赖（严守铁律 5），守住 schemas.ts ≤ 400 行。
 */

const datetime = z.iso.datetime();

/** Assistant 一律三个键（A-07）。 */
export const assistantSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  available: z.boolean(),
});

export const assistantListSchema = z.strictObject({
  assistants: z.array(assistantSchema),
});

/** 适配器的三种；规则表在 assistant-rules.ts。 */
export const assistantAdapterSchema = z.enum(ASSISTANT_ADAPTERS);

/** 环境变量的名字：^[A-Z_][A-Z0-9_]*$，不以 NEXUS_ 开头（平台给的三样不许盖）。 */
const envName = z
  .string()
  .regex(ENV_NAME_PATTERN, "环境变量的名字要像大写标识符")
  .refine((name) => !name.startsWith("NEXUS_"), "环境变量的名字不许以 NEXUS_ 开头");

const singleLine = (rule: string) => z.string().refine((text) => !CONTROL_CHARS.test(text), rule);

export const mcpStdioServerSchema = z.strictObject({
  name: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  transport: z.literal("stdio"),
  command: singleLine("命令不含控制字符").min(1).max(MCP_CMD_ARG_MAX_CHARS),
  args: z
    .array(singleLine("参数不含控制字符").min(1).max(MCP_CMD_ARG_MAX_CHARS))
    .max(MCP_ARGS_MAX)
    .optional(),
  env: z.record(envName, singleLine("环境变量值不含控制字符")).optional(),
  envNames: z.array(envName).max(MCP_ARGS_MAX).optional(),
});

export const mcpHttpServerSchema = z.strictObject({
  name: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  transport: z.enum(["http", "sse"]),
  url: singleLine("地址不含控制字符").url(),
  /** 可选：从平台服务账号环境按名读取 Bearer 令牌，库内绝不存密钥值。 */
  authEnvName: envName.optional(),
});

export const mcpServerSchema = z.discriminatedUnion("transport", [
  mcpStdioServerSchema,
  mcpHttpServerSchema,
]);

const assistantSkillsSchema = z
  .array(z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE))
  .max(ASSISTANT_SKILLS_MAX);

const assistantMcpServersSchema = z.array(mcpServerSchema).max(ASSISTANT_MCP_SERVERS_MAX);

/**
 * AssistantConfig（管理员；设计 04b「形状」+ 2026-12-10 T-0113 §5.1 增可选 skills / mcpServers）：
 * skills 与 mcpServers 在 Zod 标 .optional()（运行时恒序列化输出），确保生成的契约对存量前端夹具向后兼容。
 */
export const assistantConfigSchema = z.strictObject({
  id: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  name: z.string().min(1),
  adapter: assistantAdapterSchema,
  command: z.array(singleLine("命令的每个参数是单行、没有控制字符")),
  env: z.record(z.string(), z.string()),
  envNames: z.array(z.string()),
  model: z.string(),
  effort: z.string(),
  resume: z.boolean(),
  isDefault: z.boolean(),
  available: z.boolean(),
  createdAt: datetime,
  updatedAt: datetime,
  skills: assistantSkillsSchema.optional(),
  mcpServers: assistantMcpServersSchema.optional(),
});

/** 新建：编号可省（省了平台铸一个）；其余都可省，缺省见规则表。多一个键 400。 */
export const createAssistantRequest = z.strictObject({
  id: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE).optional(),
  name: z.string().optional(),
  adapter: assistantAdapterSchema.optional(),
  command: z.array(singleLine("命令的每个参数是单行、没有控制字符")).optional(),
  env: z.record(envName, singleLine("环境变量的值不许含控制字符")).optional(),
  envNames: z.array(envName).optional(),
  model: singleLine("模型不含控制字符").optional(),
  effort: z.string().optional(),
  resume: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  skills: assistantSkillsSchema.optional(),
  mcpServers: assistantMcpServersSchema.optional(),
});

/** 改：上面那些可改的键，至少带一个；没带的保持原值。逐字段的规则在用例里对合并后的整体判。 */
export const updateAssistantRequest = z
  .strictObject({
    name: z.string().optional(),
    adapter: assistantAdapterSchema.optional(),
    command: z.array(singleLine("命令的每个参数是单行、没有控制字符")).optional(),
    env: z.record(envName, singleLine("环境变量的值不许含控制字符")).optional(),
    envNames: z.array(envName).optional(),
    model: singleLine("模型不含控制字符").optional(),
    effort: z.string().optional(),
    resume: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    skills: assistantSkillsSchema.optional(),
    mcpServers: assistantMcpServersSchema.optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "至少带一个要改的键",
  });

/** 路径里的 assistantId 是短名，不是 UUID（设计 04b「表」）。 */
export const assistantIdParam = z.strictObject({ assistantId: z.string().min(1) });

/** 试一下：200 加 ok。通带用了多少毫秒和回话；不通带一句人话（不走错误码，同验证服务器）。 */
export const probeResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), latencyMs: z.number().int().min(0), reply: z.string() }),
  z.strictObject({ ok: z.literal(false), reason: z.string().min(1) }),
]);
export const assistantProbeSchema = probeResultSchema;

/** 管理员的清单：按创建时间升序。 */
export const assistantConfigListSchema = z.strictObject({
  assistants: z.array(assistantConfigSchema),
});
