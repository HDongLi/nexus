/**
 * 数据工单模块回的八个失败码（规格的错误码表与「外部契约（兼容）」，2026-12-03 T-0089；设计 09「契约」）。
 * 起名照 http-kit 那套 `<模块>_<事>`（同 queue_not_retryable、deploy_binding_disabled）。
 * 前五个是规格错误码表里的：取消、重试、取件各一两样；页面一族独有前三个（都是 409），artifact_gone 两族同码同状态码（410），
 * not_ready 在页面一族是 409、在兼容面上是 400（照旧契约的状态码）。
 * 后三个是两族的失败体都要有码才补的（规格的错误码表没列、状态码表列了）：取件的 Range 越界（416，两族）、
 * 兼容面追加一片时盘上字节数和 offset 不等（409）、一片超过上限（413）——状态码照旧契约，码是平台的。
 * `not_found`（404）、`invalid_request`（400）、`auth_required`（401）、`auth_forbidden`（403）、`internal_error`
 * 是全平台已有的，不在这张表里。
 */
export const dataJobsErrorCodes = {
  /** 取消：状态不是收件中或排队（规格 DJ-37、DJ-38）。 */
  notCancellable: "data_jobs_not_cancellable",
  /** 重试：状态不是失败或已取消（规格 DJ-39）。 */
  notRetryable: "data_jobs_not_retryable",
  /** 重试一条导入：暂存里的文件已被清扫（规格 DJ-39）。 */
  stagingGone: "data_jobs_staging_gone",
  /** 取件：这条不是已完成的导出（规格 DJ-29）。 */
  notReady: "data_jobs_not_ready",
  /** 取件：成品过了取走窗，已被清扫（规格 DJ-33）。 */
  artifactGone: "data_jobs_artifact_gone",
  /** 取件的 Range 越界（规格 DJ-31）。 */
  rangeNotSatisfiable: "data_jobs_range_not_satisfiable",
  /** 兼容面追加时盘上字节数和 offset 不等（规格 DJ-15；只在兼容面上出现，409；规格的错误码表没列，这里补一个）。 */
  chunkOffsetMismatch: "data_jobs_chunk_offset_mismatch",
  /** 兼容面一片超过上限（规格 DJ-16；只在兼容面上出现，413；规格的错误码表没列，这里补一个）。 */
  chunkTooLarge: "data_jobs_chunk_too_large",
} as const;
