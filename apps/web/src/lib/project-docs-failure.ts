import type { ApiFailure } from "@nexus/api-client";

/**
 * 工程文档那七个失败码的说法（设计 10「失败翻译」，规格 PD-53，2026-12-03 T-0092）。
 * 从 failure.ts 拆出来（铁律 8：单文件不超过 400 行；同 delete-blocked.ts 的拆法）：failure.ts 只留一句转问。
 * 形状和 failure.ts 的 Explanation 相容，但这里不 import 它——failure.ts 要 import 这里，互相引用成环（`pnpm run arch` 的 no-circular）。
 */
export interface ProjectDocsExplanation {
  title: string;
  detail: string;
  /** 预期内的失败不带请求号；只有这里不认得的才由 failure.ts 自己补。 */
  requestId?: string;
}

/** 服务器给了话就用它那句，没给（空的、全是空白）才用页面自己的。服务器的 message 是常量句（设计 10「位置不外漏」）。 */
function saidByServer(failure: ApiFailure, own: string): string {
  const said = failure.message.trim();
  return said === "" ? own : said;
}

/** 两个由上传队列在内部处理、不显示的码（409 回探续传、重新开传再收口）。这里认得它们，但故意不给句子。 */
const HANDLED_IN_QUEUE: ReadonlySet<string> = new Set([
  "project_docs_offset_mismatch",
  "project_docs_size_mismatch",
]);

/**
 * 工程文档的码翻成给人看的一句话；不是这一片的码回 undefined，由 failure.ts 接着翻。
 * 原因常显在那一行或那一块下面（规格 PD-53），不用浏览器原生的弹窗。
 */
export function projectDocsFailure(failure: ApiFailure): ProjectDocsExplanation | undefined {
  if (HANDLED_IN_QUEUE.has(failure.code)) return undefined;
  switch (failure.code) {
    case "project_docs_path_invalid":
      // 服务器那几句说清了是哪一样（名字里有换行、把文件夹移进它自己里面……），转述它那句。
      return { title: "路径不对", detail: saidByServer(failure, "换一个名字或位置再试。") };
    case "project_docs_conflict":
      return { title: "已经有同名的了", detail: "换个名字，或者打开原来那个。" };
    case "project_docs_too_large":
      // 服务器的话带着上限的字节数。
      return { title: "太大了", detail: saidByServer(failure, "这个文件超过上限了。") };
    case "project_docs_not_text":
      return {
        title: "不是文本文件",
        detail: "这个文件不是 UTF-8 的文本，在这里打不开。可以下载后用别的工具看。",
      };
    case "project_docs_not_found":
      return {
        title: "这次上传已经结束",
        detail: "服务器上没有这次上传了（可能过了太久）。重新拖一次，会从断点接着传。",
      };
    default:
      return undefined;
  }
}
