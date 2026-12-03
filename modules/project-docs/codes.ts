/**
 * 工程文档模块回的七个失败码（规格的错误码表，2026-12-03 T-0091；设计 10「契约」）。
 * 处理函数从这里拿，免得同一个码在两处各写一份字面量、日后改漏一处。
 * `not_found`（404）、`invalid_request`（400）、`internal_error`、`auth_required`（401）是全平台已有的，不在这张表里。
 */
export const projectDocsErrorCodes = {
  /** 400：相对路径不合 PD-07、名字不合 PD-08；该是文件夹的那一段是文件；要写、要读的路径上是文件夹；把文件夹移进它自己的子树。 */
  pathInvalid: "project_docs_path_invalid",
  /** 409：新建目录时已有同名的（PD-27）；「 (N)」从 1 试到 999 都占着（PD-09）。 */
  conflict: "project_docs_conflict",
  /** 409：追加一片时 offset 和盘上字节数不等（PD-16）。 */
  offsetMismatch: "project_docs_offset_mismatch",
  /** 409：收口时盘上字节数和申报长度不等（PD-20）。 */
  sizeMismatch: "project_docs_size_mismatch",
  /** 413：一片超过上限（PD-18）；读或写的文本超过上限（PD-34、PD-35）。 */
  tooLarge: "project_docs_too_large",
  /** 422：读文本时这个文件解不成 UTF-8（PD-34）。 */
  notText: "project_docs_not_text",
  /** 404：追加、收口、放弃一条不存在或已经不是上传中的记录（设计 10 裁决 2）；收口时盘上没有这个文件（PD-20）。 */
  uploadNotFound: "project_docs_not_found",
} as const;
