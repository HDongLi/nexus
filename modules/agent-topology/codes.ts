/**
 * 组织拓扑模块精确错误码与结构化异常（2026-12-11 T-0129，设计 §2.1、§2.3、§3.2、§4.1）。
 */

export const agentTopologyErrorCodes = {
  invalidRequest: "invalid_request",
  forbidden: "auth_forbidden",
  notFound: "not_found",
  projectNodeImmutable: "topology_project_node_immutable",
  selfLoopForbidden: "topology_self_loop_forbidden",
  projectCannotSupervise: "topology_project_cannot_supervise",
  invalidCollaborationEndpoints: "topology_invalid_collaboration_endpoints",
  nodeNameTaken: "topology_node_name_taken",
  edgeDuplicate: "topology_edge_duplicate",
  relationConflict: "topology_relation_conflict",
  cycleDetected: "topology_cycle_detected",
  maxDepthExceeded: "topology_max_depth_exceeded",
  hopLimitExceeded: "topology_hop_limit_exceeded",
  nodeDisabled: "topology_node_disabled",
  edgeRequired: "topology_edge_required",
  speechActNotAllowed: "topology_speech_act_not_allowed",
  textBlocked: "topology_text_blocked",
  targetMissingHostProject: "topology_target_missing_host_project",
  hostProjectNotFound: "topology_host_project_not_found",
} as const;

export type AgentTopologyErrorCode =
  (typeof agentTopologyErrorCodes)[keyof typeof agentTopologyErrorCodes];

export type AgentTopologyHttpStatus = 400 | 403 | 404 | 409 | 422;

export class AgentTopologyError extends Error {
  readonly status: AgentTopologyHttpStatus;
  readonly code: AgentTopologyErrorCode;
  readonly details?: Record<string, unknown> | undefined;

  constructor(
    status: AgentTopologyHttpStatus,
    code: AgentTopologyErrorCode,
    message: string,
    details?: Record<string, unknown> | undefined,
  ) {
    super(message);
    this.name = "AgentTopologyError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
