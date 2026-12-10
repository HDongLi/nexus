/**
 * 跨面协同桥统一业务错误码（2026-12-10 T-0117，设计 2B §3.2、§4.1、§4.2、§5.1）。
 */
export const faceBridgeErrorCodes = {
  notConfigured: "bridge_not_configured",
  nodeMismatch: "bridge_node_mismatch",
  accountConflict: "bridge_account_conflict",
  userDisabled: "bridge_user_disabled",
  ticketsBusy: "bridge_tickets_busy",
  ticketInvalid: "bridge_ticket_invalid",
  signatureInvalid: "bridge_signature_invalid",
  signatureExpired: "bridge_signature_expired",
  replayDetected: "bridge_replay_detected",
  payloadTooLarge: "bridge_payload_too_large",
  peerUnreachable: "bridge_peer_unreachable",
} as const;

export type FaceBridgeErrorCode = (typeof faceBridgeErrorCodes)[keyof typeof faceBridgeErrorCodes];
