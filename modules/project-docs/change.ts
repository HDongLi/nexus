import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { announceChanged, announceDeleted } from "./announce.ts";
import { withUniqueName } from "./unique.ts";
import { normalizeName } from "./rules.ts";
import type { EntryShape } from "./schemas.ts";
import { sentences } from "./sentences.ts";
import {
  entryPathOr,
  isFailure,
  locate,
  missOf,
  PROJECT_NOT_FOUND,
  relativeOr,
  splitPath,
  toEntry,
  visible,
  type Caller,
  type Failure,
  type FsStat,
  type Located,
  type ProjectDocsContext,
} from "./shared.ts";

/**
 * 改名、复制、移动、删除（规格 PD-29 到 PD-32；设计 10「浏览、搜索、读写文本、下载」，2026-12-03 T-0091）。
 * 撞名的判定不看清单、直接试：拿候选名字直接做那一步文件系统操作，报「已存在」就试下一个（PD-09、PD-28 到 PD-31）。
 * 改名和移动的末一步是 rename：POSIX 上它会悄悄盖掉同名目标，所以先看一眼目标在不在、不在才 rename（窗口极小，设计 10「遗留」）。
 * 盘上改完之后才记事件：文件系统改不成也就没有事件；事件写不进去时盘上的改动不回滚，只回 500。
 */

/** 一个位置在不在 base 之内（含 base 自己）：两边都是解析过的绝对路径。 */
function inside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** 同一个文件夹（path.relative 按平台文件系统的大小写语义比，Windows 上不分大小写）。 */
const sameFolder = (a: string, b: string): boolean => relative(a, b) === "";

/** 改名时「目标就是源自己」：Windows、macOS 上只差大小写也算（允许只改大小写，不会得到「 (1)」）。 */
function sameFile(source: string, candidate: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  return fold ? source.toLowerCase() === candidate.toLowerCase() : source === candidate;
}

/** 文件系统说「已经有了」的几种码：mkdir/open 的 EEXIST、rename 盖住非空文件夹的 ENOTEMPTY、fs.cp 的 ERR_FS_CP_EEXIST。 */
function alreadyThere(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "EEXIST" || code === "ENOTEMPTY" || code === "ERR_FS_CP_EEXIST";
}

const intoOwnSubtree = (): Failure => ({
  error: "path_invalid",
  message: sentences.pathInvalid.intoOwnSubtree,
});

/** 一个已在盘上的条目的接口形状：文件夹的 hasChildren 读一次它的子项。 */
async function entryOf(
  ctx: ProjectDocsContext,
  path: string,
  stat: FsStat,
  absolute: string,
): Promise<EntryShape> {
  return toEntry(
    path,
    stat,
    stat.kind === "directory" && (await ctx.deps.files.hasChildFolder(absolute)),
  );
}

/**
 * 复制、移动的目标文件夹：省略就是文档根（设计 10 裁决 8）；不存在一并建出来（裁决 3）。
 * 整条过 PD-07、最后一段过 PD-08（2026-12-03 审查 D-05：替人建出来的目录也是新建目录，名字的规则不能从这里绕过去；
 * 原先只过 PD-07，带控制字符的名字经 destination 建得出来，同一个名字两个入口一个收一个拒）。
 */
async function targetFolder(
  ctx: ProjectDocsContext,
  projectId: string,
  rawDestination: string | undefined,
): Promise<{ absolute: string; relative: string } | Failure> {
  const destination = rawDestination === undefined ? "" : entryPathOr(rawDestination);
  if (typeof destination !== "string") return destination;
  const resolved = await ctx.deps.files.resolveWrite(projectId, destination, "directory");
  return resolved.ok
    ? { absolute: resolved.absolute, relative: destination }
    : missOf(resolved.reason);
}

/** 改名、移动共用：目标在就回 false，不在才 rename；别的请求刚好同时占了名字也回 false（再试下一个候选）。 */
async function attemptMove(
  ctx: ProjectDocsContext,
  source: Located,
  candidate: string,
): Promise<boolean> {
  if (await ctx.deps.files.exists(candidate)) return false;
  try {
    await ctx.deps.files.rename(source.absolute, candidate);
    return true;
  } catch (err) {
    if (alreadyThere(err)) return false;
    throw err;
  }
}

/** 复制：目标里已有同名（文件或文件夹）回 false；fs.cp 自己报的「已存在」也算。 */
async function attemptCopy(
  ctx: ProjectDocsContext,
  source: Located,
  candidate: string,
): Promise<boolean> {
  if (await ctx.deps.files.exists(candidate)) return false;
  try {
    await ctx.deps.files.copy(source.absolute, candidate);
    return true;
  } catch (err) {
    if (alreadyThere(err)) return false;
    throw err;
  }
}

/** 落到目标文件夹之后：实际用上的相对路径（目标里多出的那一段）、条目、事件。 */
async function placed(
  ctx: ProjectDocsContext,
  actorId: string,
  projectId: string,
  destination: string,
  absolute: string,
  action: "renamed" | "copied" | "moved",
  traceId: string | undefined,
): Promise<{ entry: EntryShape }> {
  const name = basename(absolute);
  const path = destination === "" ? name : `${destination}/${name}`;
  const stat = await ctx.deps.files.stat(absolute);
  if (stat === undefined) throw new Error("挪过去的条目读不到");
  await announceChanged(ctx, { projectId, path, action, actorId }, traceId);
  return { entry: await entryOf(ctx, path, stat, absolute) };
}

export async function renameEntry(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  rawName: string,
  traceId: string | undefined,
): Promise<{ entry: EntryShape } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  const rule = normalizeName(rawName);
  if (!rule.ok) return { error: "path_invalid", message: sentences.pathInvalid.name };
  const source = await locate(ctx, projectId, path);
  if (isFailure(source)) return source;
  const { parent, name } = splitPath(path);
  // 改成和原来一模一样：什么都不动、不发事件（「没变就不动」）。
  if (rule.name === name) return { entry: await entryOf(ctx, path, source.stat, source.absolute) };
  const absolute = await withUniqueName(dirname(source.absolute), rule.name, async (candidate) => {
    // 目标就是源自己（Windows 上只差大小写）：直接改名，不问在不在。
    if (sameFile(source.absolute, candidate)) {
      await ctx.deps.files.rename(source.absolute, candidate);
      return true;
    }
    return attemptMove(ctx, source, candidate);
  });
  if (absolute === undefined) return { error: "conflict", message: sentences.namesExhausted };
  return placed(ctx, caller.id, projectId, parent, absolute, "renamed", traceId);
}

export async function copyEntry(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  rawDestination: string | undefined,
  traceId: string | undefined,
): Promise<{ entry: EntryShape } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  const source = await locate(ctx, projectId, path);
  if (isFailure(source)) return source;
  const target = await targetFolder(ctx, projectId, rawDestination);
  if (isFailure(target)) return target;
  // 文件夹复制进自己的子树（或自己里面）会把自己往自己里面拷：和移动同一条规矩。
  if (source.stat.kind === "directory" && inside(source.absolute, target.absolute)) {
    return intoOwnSubtree();
  }
  const { name } = splitPath(path);
  const absolute = await withUniqueName(target.absolute, name, (candidate) =>
    attemptCopy(ctx, source, candidate),
  );
  if (absolute === undefined) return { error: "conflict", message: sentences.namesExhausted };
  return placed(ctx, caller.id, projectId, target.relative, absolute, "copied", traceId);
}

export async function moveEntry(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  rawDestination: string | undefined,
  traceId: string | undefined,
): Promise<{ entry: EntryShape } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  const source = await locate(ctx, projectId, path);
  if (isFailure(source)) return source;
  const target = await targetFolder(ctx, projectId, rawDestination);
  if (isFailure(target)) return target;
  // 目标就是源所在的文件夹：什么都不动、不发事件（「没变就不动」，同 P-31）；再往上找「 (N)」没有意义。
  if (sameFolder(dirname(source.absolute), target.absolute)) {
    return { entry: await entryOf(ctx, path, source.stat, source.absolute) };
  }
  if (source.stat.kind === "directory" && inside(source.absolute, target.absolute)) {
    return intoOwnSubtree();
  }
  const { name } = splitPath(path);
  const absolute = await withUniqueName(target.absolute, name, (candidate) =>
    attemptMove(ctx, source, candidate),
  );
  if (absolute === undefined) return { error: "conflict", message: sentences.namesExhausted };
  // 移走后源位置上因此变空的文件夹一路 rmdir 到工程目录为止，工程目录不删（规格 PD-31）。
  await ctx.deps.files.pruneEmptyDirs(source.absolute, ctx.deps.files.projectDir(projectId));
  return placed(ctx, caller.id, projectId, target.relative, absolute, "moved", traceId);
}

export async function deleteEntry(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string,
  traceId: string | undefined,
): Promise<{ removed: "directory" | "file"; files: number; bytes: number } | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  // 空路径是文档根：不能删（规格 PD-32）。
  if (rawPath.replaceAll("\\", "/").replace(/\/+$/, "") === "") {
    return { error: "path_invalid", message: sentences.pathInvalid.root };
  }
  const path = relativeOr(rawPath);
  if (typeof path !== "string") return path;
  const source = await locate(ctx, projectId, path);
  if (isFailure(source)) return source;
  const gone = await ctx.deps.files.remove(source.absolute);
  await ctx.deps.files.pruneEmptyDirs(source.absolute, ctx.deps.files.projectDir(projectId));
  const removed = { removed: gone.kind, files: gone.files, bytes: gone.bytes };
  await announceDeleted(ctx, { projectId, path, ...gone, actorId: caller.id }, traceId);
  return removed;
}
