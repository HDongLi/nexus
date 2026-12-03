import { basename, join } from "node:path";
import { announceChanged } from "./announce.ts";
import { withUniqueName } from "./fs-ops.ts";
import type { EntryShape } from "./schemas.ts";
import { sentences } from "./sentences.ts";
import {
  entryPathOr,
  isFailure,
  locate,
  missOf,
  PROJECT_NOT_FOUND,
  splitPath,
  toEntry,
  visible,
  type Caller,
  type Failure,
  type ProjectDocsContext,
} from "./shared.ts";

/**
 * 新建目录、新建空文件（规格 PD-27、PD-28；设计 10「撞名的两类处置」，2026-12-03 T-0091）。
 * 父目录必须已在（404），文档根本身第一次有人往里写时才建出来（规格 PD-06）。
 * 新建目录撞名回 409、不自动改名；新建文件撞名自动「 (N)」——不看清单、直接试，完整性交给文件系统。
 * 盘上改完之后才记事件（盘上的改动在事务之前，事件写不进去时盘上的不回滚）。
 */

/**
 * 新建时父文件夹在哪（绝对路径）：上一级是文档根就按写的规矩解析（工程目录还没有就建出来）；
 * 否则父目录必须已在（规格 PD-27 的 404）。
 */
async function parentFolder(
  ctx: ProjectDocsContext,
  projectId: string,
  parent: string,
): Promise<string | Failure> {
  if (parent === "") {
    const resolved = await ctx.deps.files.resolveWrite(projectId, "", "directory");
    return resolved.ok ? resolved.absolute : missOf(resolved.reason);
  }
  const found = await locate(ctx, projectId, parent, { kind: "directory" });
  return isFailure(found) ? found : found.absolute;
}

export async function createDirectory(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  traceId: string | undefined,
): Promise<{ entry: EntryShape } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = entryPathOr(rawPath);
  if (typeof path !== "string") return path;
  const { parent, name } = splitPath(path);
  const folder = await parentFolder(ctx, projectId, parent);
  if (typeof folder !== "string") return folder;
  const absolute = join(folder, name);
  if ((await ctx.deps.files.mkdir(absolute)) === "exists")
    return { error: "conflict", message: sentences.conflict };
  const stat = await ctx.deps.files.stat(absolute);
  if (stat === undefined) throw new Error("新建的文件夹读不到");
  await announceChanged(ctx, { projectId, path, action: "created", actorId: caller.id }, traceId);
  return { entry: toEntry(path, stat, false) };
}

export async function createFile(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  traceId: string | undefined,
): Promise<{ entry: EntryShape } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = entryPathOr(rawPath);
  if (typeof path !== "string") return path;
  const { parent, name } = splitPath(path);
  const folder = await parentFolder(ctx, projectId, parent);
  if (typeof folder !== "string") return folder;
  const absolute = await withUniqueName(folder, name, async (candidate) => {
    return (await ctx.deps.files.createFile(candidate)) === "created";
  });
  if (absolute === undefined) return { error: "conflict", message: sentences.namesExhausted };
  const actualName = basename(absolute);
  const actualPath = parent === "" ? actualName : `${parent}/${actualName}`;
  const stat = await ctx.deps.files.stat(absolute);
  if (stat === undefined) throw new Error("新建的文件读不到");
  await announceChanged(
    ctx,
    { projectId, path: actualPath, action: "created", actorId: caller.id },
    traceId,
  );
  return { entry: toEntry(actualPath, stat, false) };
}
