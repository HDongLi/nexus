import type { ReturnCause } from "./events.ts";

/**
 * 平台自己写的几句句子（设计 11「任务收场的处置」「接受进队列」）：接受的答复、完成的通知、没做成的通知。
 * 纯函数：给事实，回句子。里面只有平台写的字和几样编号、短名——队列的原因是队列写的常量或常量拼的，不带路径。
 * 提交号取前七位、任务编号取前八位是给人认的短法（同队列页、工程页的记法）。
 */

/** 接受时写给提交人的答复（作者记点接受的管理员）。短名来自工程模块的只读出口（裁决 5）。 */
export function acceptedAnswer(slug: string, taskId: string): string {
  return `已接受，已进入工程 ${slug} 的队列（任务 ${shortTask(taskId)}）。做完后会在这里通知。`;
}

/** 完成的通知（规格 FB-26 的例句）：说明队列任务完成、改动合入了没有、合入了带提交号的前七位。 */
export function completedNotice(mergeCommit: string): string {
  return mergeCommit === ""
    ? "你报的意见已处理：队列任务完成，这次没有需要合入的改动。"
    : `你报的意见已处理：队列任务完成，改动已合入（提交 ${mergeCommit.slice(0, 7)}）。`;
}

/** 没做成的通知（规格 FB-28）：说明是哪个任务、因为什么、会有人再看。missing 只在对账里出现（裁决 3）。 */
export function returnedNotice(taskId: string, cause: ReturnCause, reason: string): string {
  if (cause === "missing") {
    return "你报的意见在队列里的那条任务找不到了（不该发生）。意见已回到待分拣，会有人再看。";
  }
  const why = cause === "failed" ? `失败（${reason}）` : "被取消";
  return `你报的意见这次没有做成：队列任务 ${shortTask(taskId)} ${why}。意见已回到待分拣，会有人再看。`;
}

export function shortTask(taskId: string): string {
  return taskId.slice(0, 8);
}
