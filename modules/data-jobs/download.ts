import type { ContentfulStatusCode } from "hono/utils/http-status";
import { dataJobsErrorCodes } from "./codes.ts";
import { contentDisposition, contentRange, fileStream, parseRange } from "./http-files.ts";
import { ARTIFACT_GONE_SENTENCE, NOT_READY_SENTENCE, RANGE_SENTENCE } from "./sentences.ts";
import { jobFile, sizeOf } from "./staging.ts";
import type { DataJobsContext } from "./shared.ts";

/**
 * 取件的用例（设计 09「取件」，2026-12-03 T-0089；规格 DJ-29 到 DJ-35）。两族共用：看不见、不是已完成的导出、成品不在、
 * Range 越界各回一种结果，由处理函数按族翻成页面一族的码或兼容面照旧的状态码。
 *
 * 先 stat 定状态码，再一块一块回（一块至多 64 KiB，不整份进内存）；文件在 stat 之后、打开之前没了，流出错、连接断开——
 * 成品正在被清扫的那一瞬，不做别的。
 */

export type DownloadResult =
  /** 看不见或不存在。 */
  | { kind: "not_found" }
  /** 这条不是已完成的导出（规格 DJ-29）。 */
  | { kind: "not_ready" }
  /** 成品已被清扫（规格 DJ-33）：记录还在、文件不在。 */
  | { kind: "artifact_gone" }
  /** Range 越界（规格 DJ-31）。 */
  | { kind: "unsatisfiable" }
  /** 回文件：status 200 或 206，头和流都备好了。 */
  | {
      kind: "file";
      status: 200 | 206;
      headers: Record<string, string>;
      stream: ReadableStream<Uint8Array>;
    };

export async function download(
  ctx: DataJobsContext,
  jobId: string,
  rangeHeader: string | undefined,
  signal: AbortSignal,
): Promise<DownloadResult> {
  const job = await ctx.deps.repo.byId(ctx.deps.db, jobId);
  if (job === undefined) return { kind: "not_found" };
  if (job.kind !== "export" || job.status !== "done") return { kind: "not_ready" };
  const path = jobFile(ctx.deps.stagingRoot, job.id, job.filename);
  const total = await sizeOf(path);
  if (total === undefined) return { kind: "artifact_gone" };
  const range = parseRange(rangeHeader, total);
  if (range.kind === "unsatisfiable") return { kind: "unsatisfiable" };
  const start = range.kind === "range" ? range.start : 0;
  const end = range.kind === "range" ? range.end : total - 1;
  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Content-Type": "application/octet-stream",
    "Content-Disposition": contentDisposition(job.filename),
    "Content-Length": String(total === 0 ? 0 : end - start + 1),
  };
  if (range.kind === "range") {
    headers["Content-Range"] = contentRange(start, end, total);
  }
  return {
    kind: "file",
    status: range.kind === "range" ? 206 : 200,
    headers,
    // 文件在 stat 定了状态码之后才打开（规格 DJ-30）。总长是 0 的成品（工程写了空文件又被判成成品不可能，stat 那步拦了）照 200 回空的。
    stream: total === 0 ? new ReadableStream<Uint8Array>() : fileStream(path, start, end, signal),
  };
}

export interface Refusal {
  status: ContentfulStatusCode;
  code: string;
  message: string;
}

/** 页面一族的结果翻话：码和那一句。 */
export function pageFailure(result: Exclude<DownloadResult, { kind: "file" }>): Refusal {
  switch (result.kind) {
    case "not_found":
      return { status: 404, code: "not_found", message: "没有这个数据工单或工程" };
    case "not_ready":
      return { status: 409, code: dataJobsErrorCodes.notReady, message: NOT_READY_SENTENCE };
    case "artifact_gone":
      return {
        status: 410,
        code: dataJobsErrorCodes.artifactGone,
        message: ARTIFACT_GONE_SENTENCE,
      };
    case "unsatisfiable":
      return { status: 416, code: dataJobsErrorCodes.rangeNotSatisfiable, message: RANGE_SENTENCE };
  }
}

/** 兼容面的结果翻话：状态码照旧契约（规格 DJ-65），码不变。不是已完成的导出回 400（照旧），其余同码。 */
export function compatFailure(result: Exclude<DownloadResult, { kind: "file" }>): Refusal {
  const page = pageFailure(result);
  return result.kind === "not_ready" ? { ...page, status: 400 } : page;
}
