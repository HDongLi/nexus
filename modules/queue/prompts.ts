/**
 * 发给代理的话由两段拼成（规格 Q-17、Q-18、Q-41；设计 05「派发」「人工操作」）。文本是常量，对每条任务都一样。
 *
 * 平台的说明说清四件事：你在任务沙盒里，改动提交到当前分支；不推送、不变基、不动默认分支；
 * 做完、受阻、失败都要交回执，地址和凭据在自己的环境变量里；受阻时把要人裁决的事写进回执的 asks。
 * 说明里只有环境变量的名字，没有凭据的值、没有服务器路径（规格 Q-18，单元测试与集成测试各钉一次）。
 *
 * 2026-12-02 T-0068（设计 04b 待裁点 7）：多了给真助手用的三句——用你手里的工具发这个请求、回 201 才算交上、
 * 回了 4xx 按返回里的原因改了再交、不要在答复里贴凭据的值。真助手是自己决定动作的代理，回执靠说明里的契约；
 * 仓里的假助手只认暗号，这三句对它没有影响。
 */

export const PLATFORM_PROMPT =
  "你在任务沙盒里：当前目录是这次任务的工作树，改动提交到当前分支。不推送，不变基，不动默认分支。\n" +
  "做完、受阻、失败都要交回执：向环境变量 NEXUS_API_BASE 指向的地址 POST /api/v1/receipts，" +
  "请求头 Authorization: Bearer <环境变量 NEXUS_SESSION_CREDENTIAL 的值>，正文是 JSON：" +
  "status（done、blocked、failed 之一）、report（200 字以内的结论）、" +
  "asks（受阻时要人裁决的事，每项 title、不少于两个选项的 options、key）、text（可选，全文）。" +
  "受阻时把要人裁决的事写进 asks。" +
  "用你手里的工具直接发这个请求；回 201 才算交上，回了 4xx 就按返回里的原因改了再交一次；" +
  "不要在答复里贴凭据的值。";

/** 继续时加在任务说明前面的一句（规格 Q-41）。 */
export const RESUME_PROMPT = "上次中断了，先看当前分支上已有的进度再接着做。";

/** 两段之间的空行。 */
const SEPARATOR = "\n\n";

/** 派发时发给代理的那一段：平台的说明在前，任务说明原样在后。 */
export function dispatchText(taskText: string): string {
  return PLATFORM_PROMPT + SEPARATOR + taskText;
}

/** 继续时发给代理的那一段：中断的说明在前，任务说明在后。 */
export function resumeText(taskText: string): string {
  return RESUME_PROMPT + SEPARATOR + taskText;
}
