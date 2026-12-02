/**
 * 工程这件事会回的五个失败码（规格的错误码表，2026-11-27；第四个是 2026-12-02 随删除加的，P-40；
 * 第五个随 Git 端点加，规格 GA-16，2026-12-02）。
 * 模块的处理函数从这里拿，免得同一个码在两处各写一份字面量、日后改漏一处。
 * `invalid_request`、`not_found`、`internal_error`、`auth_required` 是全平台已有的，不在这张表里。
 */
export const projectsErrorCodes = {
  /** 新建时短名已被占用（409）。 */
  slugTaken: "projects_slug_taken",
  /** 改或删一个看得见、但不是自己建的工程，又不是管理员（403）。 */
  forbidden: "projects_forbidden",
  /** 仓库没建起来，或者记录写不进库；已回到什么都没发生过（500，规格 P-20）。 */
  creationFailed: "projects_creation_failed",
  /** 删除时有挡着的情形（409，规格 P-40）；`details.reasons` 说清是哪几种。 */
  deleteBlocked: "projects_delete_blocked",
  /** Git 请求的请求体超过上限；已停止读、结束 Git 服务程序（413，规格 GA-16）。 */
  gitBodyTooLarge: "projects_git_body_too_large",
} as const;

/**
 * 删除被挡的五种情形，次序固定（规格 P-41，编排者裁决 2026-12-02；`task_open` 是设计 08 待裁点 3 采纳后加的）。
 * 回应里 `details.reasons` 按这个次序列出不重复的几种；契约里的枚举（routes.ts）和用例里的翻法（remove.ts）都从这一份取。
 */
export const DELETE_BLOCKERS = [
  "session_running",
  "sandbox_active",
  "task_open",
  "binding_enabled",
  "release_in_flight",
] as const;

export type DeleteBlocker = (typeof DELETE_BLOCKERS)[number];

/** 逐种的说法（设计 08「契约」的四句人话，加队列任务那一句）。文案不固定，这里只是实现的初值。 */
const BLOCKER_SENTENCES: Record<DeleteBlocker, string> = {
  session_running: "有会话的助手还在运行",
  sandbox_active: "有沙盒还没合入或废弃",
  task_open: "有队列任务还没收场",
  binding_enabled: "有启用中的发布绑定",
  release_in_flight: "有一次发布还没结束",
};

/**
 * 409 的那一句人话（规格 P-41）：把列出的每一种都说到，并说先处理这些再删。
 * reasons 照表排好再说，调用方给乱了次序也不乱。
 */
export function deleteBlockedMessage(reasons: readonly DeleteBlocker[]): string {
  const listed = DELETE_BLOCKERS.filter((reason) => reasons.includes(reason));
  return `这个工程现在删不了：${listed.map((reason) => BLOCKER_SENTENCES[reason]).join("；")}。先处理这些再删。`;
}
