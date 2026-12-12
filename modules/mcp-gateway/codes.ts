/**
 * 统一 Skill & MCP 反向代理安全网关错误码与领域异常（2026-12-11 T-0127，设计 §3–§5）。
 * 统一映射为 { error: { code, message, requestId, details? } }（铁律 6）。
 */

export const mcpGatewayErrorCodes = {
  notFound: "not_found",
  invalidRequest: "invalid_request",
  forbidden: "mcp_gateway_forbidden",
  slugTaken: "mcp_gateway_slug_taken",
  tokenNameTaken: "mcp_gateway_token_name_taken",
  skillCredentialBlocked: "mcp_gateway_skill_credential_blocked",
  ssrfBlocked: "mcp_gateway_ssrf_blocked",
  tokenInvalid: "mcp_gateway_token_invalid",
  tokenExpired: "mcp_gateway_token_expired",
  projectMismatch: "mcp_gateway_project_mismatch",
  payloadTooLarge: "mcp_gateway_payload_too_large",
  rateLimited: "mcp_gateway_rate_limited",
} as const;

export type McpGatewayErrorCode = (typeof mcpGatewayErrorCodes)[keyof typeof mcpGatewayErrorCodes];

export type McpGatewayErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429;

export class McpGatewayError extends Error {
  readonly status: McpGatewayErrorStatus;
  readonly code: McpGatewayErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: McpGatewayErrorStatus,
    code: McpGatewayErrorCode,
    message: string,
    details?: Record<string, unknown>,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "McpGatewayError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
