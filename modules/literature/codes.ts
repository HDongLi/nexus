/**
 * 纯粹文献馆统一错误码、业务异常与唯一约束识别（2026-12-10 T-0120，铁律 6、设计 3A §4）。
 */

export const literatureErrorCodes = {
  tokenInvalid: "literature_token_invalid",
  sourceMismatch: "literature_source_mismatch",
  forbidden: "literature_forbidden",
  tokenNameTaken: "literature_token_name_taken",
  payloadTooLarge: "literature_payload_too_large",
  textBlocked: "literature_text_blocked",
  rateLimited: "literature_rate_limited",
} as const;

export type LiteratureErrorCode = (typeof literatureErrorCodes)[keyof typeof literatureErrorCodes];
export type LiteratureErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429;

export class LiteratureError extends Error {
  readonly status: LiteratureErrorStatus;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: LiteratureErrorStatus,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "LiteratureError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 沿着 DrizzleQueryError.cause 链识别 Postgres 唯一约束冲突（23505）。 */
export function isUniqueViolation(err: unknown): boolean {
  let cursor = err;
  for (let depth = 0; depth < 8 && cursor !== null && typeof cursor === "object"; depth++) {
    if ((cursor as { code?: unknown }).code === "23505") return true;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return false;
}
