/**
 * 删除工程被挡的五种情形（规格 P-41，2026-12-02 T-0079）：值、次序、每种要对人说到的两件事。
 * 从 failure.ts 拆出来（铁律 8：单文件不超过 400 行）：这一个码的东西自己成一个文件，failure.ts 只留一行引用。
 */

/** 删除工程被挡的五种情形，次序固定（规格 P-41）。 */
export const DELETE_BLOCKERS = [
  "session_running",
  "sandbox_active",
  "task_open",
  "binding_enabled",
  "release_in_flight",
] as const;
export type DeleteBlocker = (typeof DELETE_BLOCKERS)[number];

/** 删除被挡的一种情形：是什么、去哪儿处理（设计 08「页面」那张表）。 */
export interface DeleteBlockLine {
  what: string;
  where: string;
}

/**
 * 每个原因码要对人说到的两件事（设计 08「页面」）。`task_open` 那一行设计只写了四个，
 * 第五个是编排者采纳待裁点 3 之后加的，去哪儿处理照队列规格的说法（Q-39 取消、收场的三种终态）。
 */
export const DELETE_BLOCK_LINES: Record<DeleteBlocker, DeleteBlockLine> = {
  session_running: {
    what: "有会话的助手还在运行",
    where: "会话页：等这一轮结束，或停掉它",
  },
  sandbox_active: {
    what: "有沙盒还没合入或废弃",
    where: "会话页：合入，或废弃（里面有没合入的东西时要带强制）",
  },
  task_open: { what: "有队列任务还没收场", where: "队列页：等它收场，或取消它" },
  binding_enabled: { what: "有启用中的发布绑定", where: "服务器页：管理员停用或移除" },
  release_in_flight: { what: "有一次发布还没结束", where: "服务器页：等它收场" },
};

/**
 * 只收五个值里的、不重复、照规格的次序（规格 P-41：服务器本来就这样给，
 * 但页面不靠服务器守约——给了乱序或重复的，人看到的仍是表里的次序）。不是数组当没给。
 */
export function orderBlockers(value: unknown): DeleteBlocker[] {
  if (!Array.isArray(value)) return [];
  const given = new Set(value.filter((v): v is DeleteBlocker => DELETE_BLOCKERS.includes(v)));
  return DELETE_BLOCKERS.filter((reason) => given.has(reason));
}

/** 逐条的几行：每行说什么被挡了、去哪儿处理。reasons 要已经排好序。 */
export function blockLines(reasons: readonly DeleteBlocker[]): DeleteBlockLine[] {
  return reasons.map((reason) => DELETE_BLOCK_LINES[reason]);
}

/** 删除被挡的那段话（规格 P-41 的 `message` 口径）：先逐条，再说先处理这些再删、什么都没动。 */
export function deleteBlockedDetail(reasons: readonly DeleteBlocker[]): string {
  const listed = reasons.map((reason) => DELETE_BLOCK_LINES[reason].what).join("；");
  const head = listed === "" ? "有东西挡着" : `这个工程现在删不了：${listed}。`;
  return `${head}先处理这些再删。工程原样，什么都没有动。`;
}

/**
 * 删除工程时被拒的 403 那句正文：服务器对删除和改显示名回的是同一个码、话不一样（「能删除」对「能改」），
 * 删除的对话框里照服务器的话说「删除」；服务器没给话（空的、全是空白）才用页面自己的一句（也说「删除」）。
 * 2026-12-02 T-0079：failure.ts 里 projects_forbidden 那句写的是「改」，改显示名的对话框照旧用它。
 */
export function deleteForbiddenDetail(serverMessage: string): string {
  const said = serverMessage.trim();
  return said === "" ? "只有创建者和管理员能删除这个工程。" : said;
}
