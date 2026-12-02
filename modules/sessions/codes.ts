/**
 * 会话模块的失败码（规格 A-04 的表，十六条；加助手管理的两个）。找不到和看不见用已有的 not_found（A-05），
 * 形状不合用 invalid_request（A-02），没登录用 auth_required。
 * 键名用 camelCase 的常量名（别的模块同款），值是接口上出现的码本身。
 * 末尾三个是 2026-12-01 T-0065 加的（规格「收起会话」一节）；assistantTaken、assistantInUse 是 2026-12-02 T-0067
 * 加的（设计 04b「错误码」）；处理函数里写的是字面码，这里只做登记与查阅。
 */
export const sessionsErrorCodes = {
  /** 聊天位或沙盒的名字已被占用（409）。 */
  nameTaken: "sessions_name_taken",
  /** 聊天位或沙盒到了配额（409）。 */
  quotaExceeded: "sessions_quota_exceeded",
  /** 要用的助手此刻不能用（409）。 */
  assistantUnavailable: "sessions_assistant_unavailable",
  /** 新建助手时编号已被占用（409；设计 04b「错误码」）。 */
  assistantTaken: "sessions_assistant_taken",
  /** 删除助手时还有没收起的会话在用它（409；设计 04b「错误码」）。 */
  assistantInUse: "sessions_assistant_in_use",
  /** 合入时代理正在处理（409）。 */
  sandboxBusy: "sessions_sandbox_busy",
  /** 沙盒没有未合入的提交，或者已经合入、废弃（409）。 */
  sandboxNothingToMerge: "sessions_sandbox_nothing_to_merge",
  /** 沙盒已经合入或废弃，不能启动它的会话（409）。 */
  sandboxClosed: "sessions_sandbox_closed",
  /** 合入撞上冲突，默认分支没动（409）。 */
  sandboxConflict: "sessions_sandbox_conflict",
  /** 废弃时要带强制：有未合入的提交，或者有未提交的改动（409）。 */
  sandboxUnmerged: "sessions_sandbox_unmerged",
  /** 检查件判了拦截（发消息、交回执两条路，422）。 */
  messageBlocked: "sessions_message_blocked",
  /** 附件超过上限（413）。 */
  attachmentTooLarge: "sessions_attachment_too_large",
  /** 交回执时的会话凭据没带、不对或已作废（401）。 */
  badCredential: "sessions_bad_credential",
  /** 代理进程拉不起来（500）。 */
  startFailed: "sessions_start_failed",
  /** 合入时 git 失败或超时，不是冲突（500）。 */
  mergeFailed: "sessions_merge_failed",
  /** 对主会话收起：主会话一个工程恰一个，不收起（409；规格 A-75）。 */
  mainSession: "sessions_main_session",
  /** 对沙盒会话收起：它跟着沙盒走，废弃沙盒时才收起（409；规格 A-77）。 */
  sandboxSession: "sessions_sandbox_session",
  /** 会话已经收起：不能再启动、发消息、打断（409；规格 A-76）。 */
  sessionArchived: "sessions_session_archived",
} as const;
