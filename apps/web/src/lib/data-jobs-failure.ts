import type { ApiFailure } from "@nexus/api-client";

/**
 * 数据工单那六个失败码的说法（设计 09「失败翻译」，规格 DJ-78、DJ-79，2026-12-04 T-0090）。
 * 从 failure.ts 拆出来（铁律 8：单文件不超过 400 行；同 project-docs-failure.ts 的拆法）：failure.ts 只留一句转问。
 * 形状和 failure.ts 的 Explanation 相容，但这里不 import 它——failure.ts 要 import 这里，互相引用成环（`pnpm run arch` 的 no-circular）。
 * 原因常显在那一行下面，不用浏览器原生的弹窗。
 */
export interface DataJobsExplanation {
  title: string;
  detail: string;
  /** 预期内的失败不带请求号；只有这里不认得的才由 failure.ts 自己补。 */
  requestId?: string;
}

/** 服务器给了话就用它那句，没给（空的、全是空白）才用页面自己的。服务器看得到这条工单此刻的状态，说得出是哪一种。 */
function saidByServer(failure: ApiFailure, own: string): string {
  const said = failure.message.trim();
  return said === "" ? own : said;
}

/**
 * 数据工单的码翻成给人看的一句话；不是这一片的码回 undefined，由 failure.ts 接着翻。
 * 状态对不上的两个（取消不了、不能重试）照服务器给的话转述（同队列那四个码的做法，2026-11-30 审查 D-08 的道理）：
 * 服务器的 message 是常量句，说清了是「工程正在处理，等它收场」还是「已经收场」；页面固定文案有时正好说反。
 */
export function dataJobsFailure(failure: ApiFailure): DataJobsExplanation | undefined {
  switch (failure.code) {
    case "data_jobs_not_cancellable":
      return {
        title: "现在取消不了",
        detail: saidByServer(failure, "它可能已经开始跑了，刷新后再看。"),
      };
    case "data_jobs_not_retryable":
      return {
        title: "这条工单不能重试",
        detail: saidByServer(failure, "只有失败或已取消的工单能重试。"),
      };
    case "data_jobs_staging_gone":
      // 导入失败的工单暂存里的文件已经不在（规格 DJ-78）：这一行的「重试」从此点不动，重新上传才是出路。
      return { title: "暂存已清理", detail: "导入的文件已经被清理，请重新上传。" };
    case "data_jobs_not_ready":
      // 取走的直链被拒（规格 DJ-29）：浏览器导航过去，这一句多半看不到，留给读接口响应的场合。
      return { title: "还没有成品", detail: "只有已完成的导出才有文件可取。" };
    case "data_jobs_artifact_gone":
      // 成品过了取走窗（规格 DJ-33）。
      return { title: "成品已过期", detail: "导出的文件过了取走期限，已被清理。请重新导出。" };
    case "data_job_in_flight":
      // 发布预检的第八种原因（规格 RL-35、RL-38）：确认卡里逐条显示的那句在 lib/deploy.ts 的 REASON_SENTENCES；
      // 这里是「第二下还是被拒」时接住的那一句——发起那一下服务器会再预检一遍，两次之间状态可能变了。
      return { title: "有数据工单还在跑", detail: "等它收场再发布；状态在工程的数据页。" };
    default:
      return undefined;
  }
}
