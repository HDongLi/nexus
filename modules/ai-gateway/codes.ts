/**
 * AI 网关专属错误码与领域异常（规格错误码表，设计 P5「错误码表」，2026-12-06）。
 * 14 个错误码均以 `ai_gateway_` 开头；另与全仓共用 `invalid_request` / `not_found`。
 */

export const aiGatewayErrorCodes = {
  disabled: "ai_gateway_disabled",
  providerUnconfigured: "ai_gateway_provider_unconfigured",
  providerSlugTaken: "ai_gateway_provider_slug_taken",
  providerInUse: "ai_gateway_provider_in_use",
  providerModelsConflict: "ai_gateway_provider_models_conflict",
  defaultCapabilityInUse: "ai_gateway_default_capability_in_use",
  appExists: "ai_gateway_app_exists",
  tokenInvalid: "ai_gateway_token_invalid",
  unknownCapability: "ai_gateway_unknown_capability",
  quotaExceeded: "ai_gateway_quota_exceeded",
  overloaded: "ai_gateway_overloaded",
  payloadTooLarge: "ai_gateway_payload_too_large",
  upstreamUnreachable: "ai_gateway_upstream_unreachable",
  upstreamTimeout: "ai_gateway_upstream_timeout",
} as const;

export type AiGatewayErrorCode = (typeof aiGatewayErrorCodes)[keyof typeof aiGatewayErrorCodes];

export type AiGatewayErrorStatus = 400 | 401 | 404 | 409 | 413 | 429 | 502 | 503 | 504;

export class AiGatewayError extends Error {
  readonly status: AiGatewayErrorStatus;
  readonly code: AiGatewayErrorCode | "invalid_request" | "not_found";
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: AiGatewayErrorStatus,
    code: AiGatewayErrorCode | "invalid_request" | "not_found",
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AiGatewayError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 构造 400 字段级校验错误（与框架 validationHook 的 details.issues 对齐）。 */
export function fieldInvalid(path: string, message: string): AiGatewayError {
  return new AiGatewayError(400, "invalid_request", message, {
    issues: [{ path, message }],
  });
}
