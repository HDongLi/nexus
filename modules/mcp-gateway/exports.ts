/**
 * 模块公开符号转手清单（2026-12-11 T-0127，由唯一出口 index.ts 统一转出，严守铁律 3 与铁律 8）。
 */

export { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
export type { McpGatewayErrorCode, McpGatewayErrorStatus } from "./codes.ts";
export {
  builtinCredentialInspection,
  mergeInspectionHits,
  type McpGatewayInspection,
  type McpInspectionHit,
  type McpInspectionResult,
  type McpInspectionVerdict,
} from "./credential-rules.ts";
export {
  decryptUpstreamSecret,
  deriveGatewayCipherKey,
  encryptUpstreamSecret,
  formatUpstreamAuthHeader,
  maskSecretValue,
} from "./crypto.ts";
export {
  CATALOG_SERVER_DELETED,
  CATALOG_SERVER_UPSERTED,
  CATALOG_SKILL_DELETED,
  CATALOG_SKILL_UPSERTED,
  gatewayCaseKey,
  MCP_GATEWAY_EVENT_NAMES,
  payloadSchemas,
  PROJECT_BINDINGS_UPDATED,
  PROJECT_SERVER_DELETED,
  PROJECT_SERVER_UPSERTED,
  PROJECT_SKILL_DELETED,
  PROJECT_SKILL_UPSERTED,
  RPC_CALLED,
  TOKEN_ISSUED,
  TOKEN_REVOKED,
  type McpGatewayEventName,
  type McpRpcOutcome,
} from "./events.ts";
export { callUpstreamMcpHttp, McpOutboundError, type McpOutboundErrorKind } from "./outbound.ts";
export {
  createMcpGatewayRepo,
  type McpGatewayCatalogRepo,
  type McpGatewayProjectsRepo,
  type McpGatewayRepo,
  type McpGatewayTokensRepo,
} from "./repo.ts";
export { mcpGatewayRpcContract } from "./routes-rpc.ts";
export { mcpGatewayContract } from "./routes.ts";
export {
  formatNamespacedToolName,
  inspectSkillFields,
  mergeEffectiveServers,
  mergeEffectiveSkills,
  normalizeSlug,
  parseNamespacedToolName,
  validateAuthHeaderName,
  validateStdioConfig,
} from "./rules.ts";
export {
  mcpGatewayGlobalServers,
  mcpGatewayGlobalSkills,
  mcpGatewayProjectServers,
  mcpGatewayProjectSkills,
  mcpGatewayServerBindings,
  mcpGatewaySkillBindings,
  mcpGatewayTokens,
} from "./schema.ts";
export type {
  CreateGlobalMcpServerInput,
  CreateMcpGatewayTokenInput,
  CreateProjectMcpServerInput,
  CreateSkillInput,
  EffectiveCapabilitiesShape,
  GlobalMcpServerShape,
  GlobalSkillShape,
  McpGatewayTokenShape,
  McpJsonRpcRequest,
  McpJsonRpcResponse,
  ProjectCapabilitiesShape,
  ProjectMcpServerShape,
  ProjectSkillShape,
  SetProjectBindingsInput,
  UpdateGlobalMcpServerInput,
  UpdateProjectMcpServerInput,
  UpdateSkillInput,
} from "./schemas.ts";
export type {
  AuthenticatedGatewayToken,
  McpGatewayService,
  McpRpcDispatchResult,
  RpcTokenAuthOutcome,
} from "./service.ts";
export {
  DEFAULT_MCP_GATEWAY_TUNING,
  type Caller,
  type McpGatewayDeps,
  type McpGatewayLog,
  type McpGatewayTuning,
  type McpToolGuardrailDecision,
  type McpToolGuardrailEvaluator,
  type McpToolGuardrailInput,
  type OpenhandsGatewayCapabilities,
  type OpenhandsGatewayMcpEntry,
  type OpenhandsGatewaySkill,
} from "./shared.ts";
export {
  createSsrfSafeLookup,
  isBlockedSsrfIp,
  parseIpv4,
  parseIpv6Words,
  validateUpstreamUrl,
  type DnsLookupAllFn,
  type SsrfCheckOptions,
} from "./ssrf.ts";
export {
  constantTimeHashEquals,
  extractGatewayBearerToken,
  hashMcpGatewayToken,
  isGatewayTokenSyntaxValid,
  issueMcpGatewayToken,
  MCP_GATEWAY_TOKEN_DISPLAY_PREFIX_LENGTH,
  MCP_GATEWAY_TOKEN_PREFIX,
  MCP_GATEWAY_TOKEN_RANDOM_BYTES,
  secondsUntilNextUtcMinute,
  utcMinuteOf,
} from "./tokens.ts";
