export { isUniqueViolation } from "@nexus/db";

/**
 * 控制芯核业务错误码与结构化异常（2026-12-10 T-0121，设计 3B §4.1、§4.3、§4.4）。
 */
export const cyberneticsErrorCodes = {
  gatewayApprovalMandatory: "cybernetics_gateway_approval_mandatory",
  approvalInFlight: "cybernetics_approval_in_flight",
  approvalNotPending: "cybernetics_approval_not_pending",
  routeRejected: "cybernetics_route_rejected",
  dispatchFailed: "cybernetics_dispatch_failed",
  textBlocked: "cybernetics_text_blocked",
} as const;

export type CyberneticsErrorCode =
  (typeof cyberneticsErrorCodes)[keyof typeof cyberneticsErrorCodes];

export type CyberneticsErrorStatus = 400 | 403 | 404 | 409 | 422 | 502;

export class CyberneticsError extends Error {
  readonly status: CyberneticsErrorStatus;
  readonly code: string;
  readonly details?: Record<string, unknown> | undefined;

  constructor(
    status: CyberneticsErrorStatus,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CyberneticsError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
