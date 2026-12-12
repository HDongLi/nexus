/**
 * 在途任务球权计分牌模块的统一错误码与业务异常（2026-12-10 T-0120，铁律 6、设计 3A §1.3 & §3.4）。
 */

export const stalkerErrorCodes = {
  forbidden: "stalker_forbidden",
  itemNotFound: "stalker_item_not_found",
  alreadyTerminal: "stalker_already_terminal",
  illegalTransition: "stalker_illegal_transition",
  unauthorizedDirection: "stalker_unauthorized_direction",
  queryLimitExceeded: "stalker_query_limit_exceeded",
  hopLimitExceeded: "stalker_hop_limit_exceeded",
  pledgeRequiresDeadline: "stalker_pledge_requires_deadline",
} as const;

export type StalkerErrorCode = (typeof stalkerErrorCodes)[keyof typeof stalkerErrorCodes];
export type StalkerErrorStatus = 400 | 403 | 404 | 409;

export class StalkerError extends Error {
  readonly status: StalkerErrorStatus;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: StalkerErrorStatus,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "StalkerError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
