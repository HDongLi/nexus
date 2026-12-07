/**
 * 服务端预览中继模块专属错误码（PR-01..PR-14，设计 D2，2026-12-07）。
 * 其余通用错误（invalid_request、auth_required、csrf_origin_mismatch、not_found、internal_error）沿用平台口径。
 */
export const previewRelayErrorCodes = {
  inFlight: "preview_relay_in_flight",
  capacityReached: "preview_relay_capacity_reached",
  sandboxClosed: "preview_relay_sandbox_closed",
  declarationMissing: "preview_relay_declaration_missing",
  declarationInvalid: "preview_relay_declaration_invalid",
  payloadTooLarge: "preview_relay_payload_too_large",
  upstreamFailed: "preview_relay_upstream_failed",
  notRunning: "preview_relay_not_running",
  portExhausted: "preview_relay_port_exhausted",
  upstreamTimeout: "preview_relay_upstream_timeout",
} as const;

export type PreviewRelayErrorCode =
  (typeof previewRelayErrorCodes)[keyof typeof previewRelayErrorCodes];

/** 每个专属错误码对应的面向开发者人话（零内部端口、进程号与服务器路径，PR-04）。 */
export const previewRelayErrorMessages: Record<PreviewRelayErrorCode, string> = {
  preview_relay_in_flight: "该工程的预览正处于启动或停止迁移中，请稍后再试",
  preview_relay_capacity_reached: "全平台同时运行的预览实例数量已达上限，请先停止其他预览后再试",
  preview_relay_sandbox_closed: "目标沙盒已经合入或废弃，无法启动预览",
  preview_relay_declaration_missing:
    "目标提交根目录缺少 nexus.preview.json（且无 nexus.deploy.json 可回落），无法启动预览",
  preview_relay_declaration_invalid: "目标提交的预览声明格式不合法或包含不允许的字段，请修正后重试",
  preview_relay_payload_too_large: "预览代理请求体超过平台限制",
  preview_relay_upstream_failed: "无法连接到运行中的预览应用，请查看预览日志或重新启动",
  preview_relay_not_running: "该工程的预览实例当前未处于运行状态，请先启动预览",
  preview_relay_port_exhausted: "平台预览端口池暂时已满，请先停止闲置预览后重试",
  preview_relay_upstream_timeout: "等待预览应用响应超时，请稍后再试或查看预览日志",
};
