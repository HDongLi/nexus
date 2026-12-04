import { ExecutorError, reasonFor } from "@nexus/servers";
import type { DeclarationSource } from "./schemas.ts";

/**
 * 数据地图的几句人话（设计 13「文件怎么分」的 sentences.ts，2026-12-04 T-0097）：声明的五种来路、量不到的几种原因、
 * 审计没量成的原因。都是平台写的句子——命令的原始输出、服务器上的路径一个字不进（规格 DM-06、DM-13）。
 * 页面照显示，不另翻译。
 */

/** 声明的五种来路各一句（规格 DM-13；deployed 没有话）。 */
export const DECLARATION_REASONS: Record<DeclarationSource, string> = {
  deployed: "",
  missing: "这一版没有声明数据路径",
  invalid: "这一版的数据声明不合形",
  unreadable: "声明读不出来，下一轮再试",
  not_deployed: "还没发成过，没有可读的声明",
};

/** 发成过、还没有行的落点（发成到发成即量落地之间的几秒；设计 13 裁决 5）：借 unreadable，话是另一句。 */
export const PENDING_REASON = "还没有量到这一处，下一轮再试";

/** 一条路径量不到的原因（规格 DM-34：「量不到」不是「不存在」）。 */
export const PATH_REASONS = {
  permission: "权限不够，量不到",
  other: "量不到",
  /** 命令成了却没回这一条、或那一行读不懂：平台自己认的「量不到」。 */
  unanswered: "量文件的命令没有回这一条的结果",
} as const;

/** 测量一轮没量成的原因（规格 DM-35 的那几句；执行器那一族的句子从 reasonFor 来，不重抄）。 */
export const MEASURE_PROBLEMS = {
  noKey: "平台没有配部署钥匙",
  noConnection: "这台服务器没有配连接档案",
  noAppRoot: "这台服务器没有配应用根目录",
  badAppRoot: "这台服务器的应用根目录不合成式",
  commandFailed: "量文件的命令在这台服务器上没有跑成",
  unreadableOutput: "量文件的命令回了读不懂的结果",
} as const;

/** 审计没量成的原因（规格 DM-44：不得显示成「没有发现」）。 */
export const AUDIT_SENTENCES = {
  /** 执行器拒绝、没配钥匙等：加在测量那一句的前面。 */
  failedPrefix: "完整性检查没有量成：",
  /** 远端脚本自己非零退出（审计那支命令）。 */
  commandFailed: "完整性检查的命令在这台服务器上没有跑成",
  noCurrent: "发布目录不在了，完整性检查没有做",
  namesUnreadable: "这一版的文件清单读不出来，完整性检查没有做",
  partiallyUnreadable: "有的目录量不到（权限不够，或名字带控制字符）",
  /**
   * 命令成了、输出不是空的却一行都读不出（服务器的外壳往标准输出里说话了）：只换 reason，发现和 checkedAt 留着上一轮的
   * （2026-12-04 审查 D-02：原先按「量成了、没有发现」记，上一轮的发现被清掉，和真的没有发现分不出来）。
   */
  unreadableOutput: "完整性检查的命令回了读不懂的结果",
  /** 有行读不懂、其余读出了：加在 reason 里，发现照这一轮的给（审查 D-02）。 */
  someUnreadable: "有的结果读不懂",
} as const;

/**
 * 执行器拒绝时写进 problem 的那一句：连不上那一族用执行器现成的句子（「连不上这台服务器」「平台认不过钥匙……」
 * 「10 秒内没有回应」……，reasonFor 已经按 kind 分好）；远端脚本自己非零退出是「命令没有跑成」——哪一支命令由调用方给
 * （测量、审计各一句）。纯函数。
 */
export function problemOf(
  err: ExecutorError,
  timeoutMs: number,
  commandFailed: string = MEASURE_PROBLEMS.commandFailed,
): string {
  if (err.kind === "remote_failed") return commandFailed;
  return reasonFor(err.kind, timeoutMs);
}
