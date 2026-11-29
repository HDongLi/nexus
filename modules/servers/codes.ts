/**
 * 服务器登记会回的三个失败码（规格的错误码表，2026-11-30）。都是 409。
 * 模块的处理函数从这里拿，免得同一个码在两处各写一份字面量、日后改漏一处。
 * `invalid_request`、`not_found`、`internal_error`、`auth_required`、`auth_forbidden` 是全平台已有的，不在这张表里。
 */
export const serversErrorCodes = {
  /** 建服务器或改名时名字已被占用，不分大小写（规格 RL-11）。 */
  nameTaken: "servers_name_taken",
  /** 要删的服务器上还有绑定。是库的引用约束拒绝的，系统只把它翻译成这个码（规格 RL-19）。 */
  hasBindings: "servers_has_bindings",
  /** 验证连接：平台没配部署钥匙，或这台没配连接档案（规格 RL-14、RL-20）。 */
  unconfigured: "servers_unconfigured",
} as const;
