/**
 * 发布模块回的六个失败码（规格的错误码表，2026-11-30 第 6 片第二波；设计 06b「契约」；2026-12-03 加最后一个）。
 * 前五个是 409，最后一个是 422。处理函数从这里拿，免得同一个码在两处各写一份字面量、日后改漏一处。
 * `not_found`（404）、`invalid_request`（400）、`internal_error`、`auth_required`、`auth_forbidden` 是全平台已有的，不在这张表里。
 */
export const deployErrorCodes = {
  /** 发起发布：绑定已停用（规格 RL-24、RL-36）。 */
  bindingDisabled: "deploy_binding_disabled",
  /** 发起发布：这个工程或这台服务器上有在途的发布；移除绑定：这条绑定上有在途的发布（规格 RL-23、RL-37）。 */
  releaseInFlight: "deploy_release_in_flight",
  /** 发起发布：连不上这台服务器，或平台没配部署钥匙，或这台的应用根目录没配（规格 RL-35、设计 06b 的「预检」）。 */
  serverUnreachable: "deploy_server_unreachable",
  /** 一键回退：这台服务器上没有上一次发成的提交（规格 RL-55）。 */
  nothingToRollback: "deploy_nothing_to_rollback",
  /** 要发的提交里没有部署声明，或声明不合形（规格 RL-26）。 */
  declarationInvalid: "deploy_declaration_invalid",
  /**
   * 发起发布：这个工程有在跑的数据工单（规格 RL-35、RL-38，2026-12-03；设计 09「模块边界」）。
   * 码名照规格的错误码表逐字：不带 deploy_ 前缀（它是发布规格里唯一一个和数据工单共用的名字）。
   */
  dataJobInFlight: "data_job_in_flight",
} as const;
