import { ruleInspection, type Inspection } from "@nexus/sessions";

/**
 * 检查件：闸包着规则层（规格 IN-07、IN-14、IN-22；设计 12「检查件与配置快照」，2026-12-03 T-0095）。
 * 交给会话模块和队列模块的那一个函数 `inspect(text, direction, projectId)`——`Inspection` 的形状一字不变，
 * 所以它是同步的：不发请求、不读库，每次调用读配置快照。
 *
 * 1. 快照里闸是关的 → 放行：原文、hits 空、结论 passed（不脱敏、不拦、不发 sessions.message.redacted，模型层也不跑）。
 * 2. 否则 → 规则层。
 * 规则层自己永远只给放行和脱敏；闸关着只有放行——结论只有三种，脱敏时文本一定不等于原文（单元测试枚举钉住）。
 */
export function createGate(readConfig: () => { enabled: boolean }): Inspection {
  return (text, direction, projectId) => {
    if (!readConfig().enabled) return { text, hits: [], verdict: "passed" };
    return ruleInspection(text, direction, projectId);
  };
}
