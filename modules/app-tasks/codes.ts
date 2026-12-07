/**
 * 托管应用任务投递模块专属错误码与领域异常（规格错误码表，设计 P4，2026-12-07）。
 * 5 个专属码均以 `app_tasks_` 开头；另复用全仓 `invalid_request` 与 `not_found`。
 */

export const appTasksErrorCodes = {
  tokenInvalid: "app_tasks_token_invalid",
  tokenNameTaken: "app_tasks_token_name_taken",
  payloadTooLarge: "app_tasks_payload_too_large",
  textBlocked: "app_tasks_text_blocked",
  rateLimited: "app_tasks_rate_limited",
} as const;

export type AppTasksErrorCode = (typeof appTasksErrorCodes)[keyof typeof appTasksErrorCodes];

export type AppTasksErrorStatus = 400 | 401 | 404 | 409 | 413 | 422 | 429;

export class AppTasksError extends Error {
  readonly status: AppTasksErrorStatus;
  readonly code: AppTasksErrorCode | "invalid_request" | "not_found";
  readonly details: Record<string, unknown> | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: AppTasksErrorStatus,
    code: AppTasksErrorCode | "invalid_request" | "not_found",
    message: string,
    details?: Record<string, unknown>,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AppTasksError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
