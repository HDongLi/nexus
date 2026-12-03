import { mimeTypeOf } from "./mime.ts";
import {
  isFailure,
  locate,
  PROJECT_NOT_FOUND,
  relativeOr,
  splitPath,
  visible,
  type Caller,
  type Failure,
  type ProjectDocsContext,
} from "./shared.ts";

/**
 * 下载（规格 PD-33；设计 10「下载」，2026-12-03 T-0091）：先 stat 定长度，再把文件接成一条流一块一块回，不整份进内存。
 * stat 之后文件还在长（正在上传，规格 PD-23）也只回 stat 那一刻的那一段：流读到 length − 1 为止，Content-Length 和正文对得上。
 * 现在不做 Range：调用方不带 Accept-Ranges，带了 Range 也回 200 整份（设计 10 非目标）。
 * 响应头由处理函数按 http-files.ts 拼：Content-Disposition 里只有相对路径的最后一段（规格 PD-04）。
 */

export interface Download {
  /** 相对路径的最后一段：给 Content-Type 和 Content-Disposition 用，盘上的位置不出模块。 */
  name: string;
  mimeType: string;
  /** stat 那一刻盘上的字节数。 */
  length: number;
  body: ReadableStream<Uint8Array>;
}

export async function openDownload(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
): Promise<Download | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  const file = await locate(ctx, projectId, path, { kind: "file" });
  if (isFailure(file)) return file;
  const name = splitPath(path).name;
  return {
    name,
    mimeType: mimeTypeOf(name),
    length: file.stat.size,
    body: ctx.deps.files.stream(file.absolute, file.stat.size),
  };
}
