import { announceChanged } from "./announce.ts";
import type { EntryShape } from "./schemas.ts";
import {
  isFailure,
  locate,
  PROJECT_NOT_FOUND,
  relativeOr,
  toEntry,
  visible,
  type Caller,
  type Failure,
  type ProjectDocsContext,
} from "./shared.ts";

/**
 * 读文本、写文本（规格 PD-34、PD-35；设计 10「浏览、搜索、读写文本、下载」，2026-12-03 T-0091）。
 * 上限都是 textMaxBytes（缺省 1 MiB）：读之前先 stat，超了回 413、一个字节都不读；写的正文的 UTF-8 字节数超了回 413、文件不动。
 * BOM 保留（设计 10 裁决 4）：解码时不吞，它作为第一个字符留在正文里（页面上看不见），写回时原样；换行原样。
 * 二进制的判法只有一条：解不成 UTF-8 就是（422）。
 */

export async function readText(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
): Promise<{ path: string; content: string } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  const file = await locate(ctx, projectId, path, { kind: "file" });
  if (isFailure(file)) return file;
  const limit = ctx.deps.tuning.textMaxBytes;
  if (file.stat.size > limit) return { error: "too_large", limitBytes: limit };
  const bytes = await ctx.deps.files.readFile(file.absolute);
  // stat 和读之间文件长了个儿：同样拒，不把超限的解出来。
  if (bytes.byteLength > limit) return { error: "too_large", limitBytes: limit };
  try {
    return {
      path,
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } catch {
    return { error: "not_text" };
  }
}

export async function writeText(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  content: string,
  traceId: string | undefined,
): Promise<{ entry: EntryShape } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  // 只对已存在的文件：不存在 404，文件夹 400（规格 PD-35）。
  const file = await locate(ctx, projectId, path, { kind: "file" });
  if (isFailure(file)) return file;
  const limit = ctx.deps.tuning.textMaxBytes;
  if (Buffer.byteLength(content, "utf8") > limit) return { error: "too_large", limitBytes: limit };
  await ctx.deps.files.writeFile(file.absolute, content);
  const stat = await ctx.deps.files.stat(file.absolute);
  if (stat === undefined) throw new Error("写完的文件读不到");
  await announceChanged(ctx, { projectId, path, action: "edited", actorId: caller.id }, traceId);
  return { entry: toEntry(path, stat, false) };
}
