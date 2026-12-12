import { ontologyObjectTypeSchema, ontologyToolMutabilitySchema } from "@nexus/ontology";
import { z, type ZodType } from "zod";

/**
 * 统一 Skill & MCP 网关 EventLog 审计事件定义与严格载荷 Schema（2026-12-11 T-0127，设计 §1.6 & §5.3）。
 *
 * - source 固定为 `"mcp-gateway"`；
 * - 发射前强制经 payloadSchemas 校验（多一键或少一键即抛错回滚，严守零密钥、零密文、零原始请求体）；
 * - 携带 projectId、actorId、caseKey（`mcp-gateway:${projectId}`）、title、summary、severity，
 *   无需修改 modules/literature 即可由文献馆游标消费器自动归入对应工程审计案卷。
 */

const uuid = z.uuid();
const datetime = z.iso.datetime();
const severitySchema = z.enum(["info", "warn", "critical"]);

export const TOKEN_ISSUED = "mcp-gateway.token.issued";
export const TOKEN_REVOKED = "mcp-gateway.token.revoked";
export const RPC_CALLED = "mcp-gateway.rpc.called";
export const CATALOG_SKILL_UPSERTED = "mcp-gateway.catalog.skill.upserted";
export const CATALOG_SKILL_DELETED = "mcp-gateway.catalog.skill.deleted";
export const CATALOG_SERVER_UPSERTED = "mcp-gateway.catalog.server.upserted";
export const CATALOG_SERVER_DELETED = "mcp-gateway.catalog.server.deleted";
export const PROJECT_SKILL_UPSERTED = "mcp-gateway.project.skill.upserted";
export const PROJECT_SKILL_DELETED = "mcp-gateway.project.skill.deleted";
export const PROJECT_SERVER_UPSERTED = "mcp-gateway.project.server.upserted";
export const PROJECT_SERVER_DELETED = "mcp-gateway.project.server.deleted";
export const PROJECT_BINDINGS_UPDATED = "mcp-gateway.project.bindings.updated";

export const MCP_GATEWAY_EVENT_NAMES = [
  TOKEN_ISSUED,
  TOKEN_REVOKED,
  RPC_CALLED,
  CATALOG_SKILL_UPSERTED,
  CATALOG_SKILL_DELETED,
  CATALOG_SERVER_UPSERTED,
  CATALOG_SERVER_DELETED,
  PROJECT_SKILL_UPSERTED,
  PROJECT_SKILL_DELETED,
  PROJECT_SERVER_UPSERTED,
  PROJECT_SERVER_DELETED,
  PROJECT_BINDINGS_UPDATED,
] as const;

export type McpGatewayEventName = (typeof MCP_GATEWAY_EVENT_NAMES)[number];

export const rpcOutcomeValues = [
  "ok",
  "redacted_out",
  "blocked_in",
  "blocked_out",
  "denied",
  "guardrail_denied",
  "approval_required",
  "upstream_timeout",
  "upstream_error",
] as const;

export type McpRpcOutcome = (typeof rpcOutcomeValues)[number];

export const tokenIssuedPayload = z.strictObject({
  tokenId: uuid,
  projectId: uuid,
  name: z.string().min(1),
  tokenPrefix: z.string().min(1),
  rateLimitPerMinute: z.number().int().min(1),
  expiresAt: datetime.nullable(),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const tokenRevokedPayload = z.strictObject({
  tokenId: uuid,
  projectId: uuid,
  name: z.string().min(1),
  tokenPrefix: z.string().min(1),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const rpcCalledPayload = z.strictObject({
  projectId: uuid,
  tokenId: uuid,
  tokenPrefix: z.string().min(1),
  method: z.string().min(1),
  targetName: z.string(),
  serverSlug: z.string(),
  outcome: z.enum(rpcOutcomeValues),
  latencyMs: z.number().int().min(0),
  redacted: z.boolean(),
  hitTypes: z.array(z.string()),
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: severitySchema,
});

export const catalogSkillUpsertedPayload = z.strictObject({
  skillId: uuid,
  slug: z.string().min(1),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  actorId: uuid,
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const catalogSkillDeletedPayload = z.strictObject({
  skillId: uuid,
  slug: z.string().min(1),
  actorId: uuid,
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const catalogServerUpsertedPayload = z.strictObject({
  serverId: uuid,
  slug: z.string().min(1),
  transport: z.enum(["http", "stdio"]),
  hasSecret: z.boolean(),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  actorId: uuid,
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const catalogServerDeletedPayload = z.strictObject({
  serverId: uuid,
  slug: z.string().min(1),
  actorId: uuid,
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const projectSkillUpsertedPayload = z.strictObject({
  projectId: uuid,
  skillId: uuid,
  slug: z.string().min(1),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const projectSkillDeletedPayload = z.strictObject({
  projectId: uuid,
  skillId: uuid,
  slug: z.string().min(1),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const projectServerUpsertedPayload = z.strictObject({
  projectId: uuid,
  serverId: uuid,
  slug: z.string().min(1),
  transport: z.literal("http"),
  hasSecret: z.boolean(),
  mutability: ontologyToolMutabilitySchema,
  targetObjectTypes: z.array(ontologyObjectTypeSchema),
  enabled: z.boolean(),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const projectServerDeletedPayload = z.strictObject({
  projectId: uuid,
  serverId: uuid,
  slug: z.string().min(1),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const projectBindingsUpdatedPayload = z.strictObject({
  projectId: uuid,
  globalSkillIds: z.array(uuid),
  globalServerIds: z.array(uuid),
  actorId: uuid,
  caseKey: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: z.literal("info"),
});

export const payloadSchemas: Record<McpGatewayEventName, ZodType> = {
  [TOKEN_ISSUED]: tokenIssuedPayload,
  [TOKEN_REVOKED]: tokenRevokedPayload,
  [RPC_CALLED]: rpcCalledPayload,
  [CATALOG_SKILL_UPSERTED]: catalogSkillUpsertedPayload,
  [CATALOG_SKILL_DELETED]: catalogSkillDeletedPayload,
  [CATALOG_SERVER_UPSERTED]: catalogServerUpsertedPayload,
  [CATALOG_SERVER_DELETED]: catalogServerDeletedPayload,
  [PROJECT_SKILL_UPSERTED]: projectSkillUpsertedPayload,
  [PROJECT_SKILL_DELETED]: projectSkillDeletedPayload,
  [PROJECT_SERVER_UPSERTED]: projectServerUpsertedPayload,
  [PROJECT_SERVER_DELETED]: projectServerDeletedPayload,
  [PROJECT_BINDINGS_UPDATED]: projectBindingsUpdatedPayload,
};

export function gatewayCaseKey(projectId: string): string {
  return `mcp-gateway:${projectId}`;
}
