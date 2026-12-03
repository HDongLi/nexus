import { join } from "node:path";
import type { EntryKind } from "./events.ts";
import type { EntryShape } from "./schemas.ts";
import {
  childEntry,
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
 * 列目录、子文件夹、搜索（规格 PD-25、PD-26、PD-36；设计 10「浏览、搜索、读写文本、下载」，2026-12-03 T-0091）。
 * 只读盘，不建任何东西，不发事件。
 */

/** 两个名字按码点比（逐个码点，短的在前）：显式的次序，不随系统区域变，不用 localeCompare。 */
function byCodePoints(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    const x = left[i]?.codePointAt(0) ?? 0;
    const y = right[i]?.codePointAt(0) ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

/** 列目录的次序（规格 PD-25）：文件夹在前；各组按小写后的码点排，相同再按原名。不分大小写是显式的，和文件系统无关。 */
export function compareChildren(
  a: { kind: EntryKind; name: string },
  b: { kind: EntryKind; name: string },
): number {
  if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
  const lower = byCodePoints(a.name.toLowerCase(), b.name.toLowerCase());
  return lower !== 0 ? lower : byCodePoints(a.name, b.name);
}

export interface EntryList {
  entries: EntryShape[];
  truncated: boolean;
}

/**
 * 找到要列的文件夹：path 省略或空串是文档根（只有这里和子文件夹两处把空串读作根，规格 PD-07）。
 * 工程目录还没建出来时列目录是 404（页面按「还没有文档」的空态处理）。
 */
export async function openFolder(
  ctx: ProjectDocsContext,
  projectId: string,
  rawPath: string | undefined,
): Promise<{ absolute: string; relative: string } | Failure> {
  let relative = "";
  if (rawPath !== undefined && rawPath !== "") {
    const rule = relativeOr(rawPath);
    if (typeof rule !== "string") return rule;
    relative = rule;
  }
  const found = await locate(ctx, projectId, relative, { kind: "directory" });
  return isFailure(found) ? found : { absolute: found.absolute, relative };
}

export async function listEntries(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string | undefined,
): Promise<EntryList | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const folder = await openFolder(ctx, projectId, rawPath);
  if (isFailure(folder)) return folder;
  const children = (await ctx.deps.files.children(folder.absolute)).sort(compareChildren);
  // 至多 entryLimit 个，多了 truncated 真、回最前面的（规格 PD-38）。
  const shown = children.slice(0, ctx.deps.tuning.entryLimit);
  return {
    entries: await Promise.all(shown.map((child) => childEntry(ctx, folder, child))),
    truncated: children.length > shown.length,
  };
}

/** 子文件夹（规格 PD-26）：同列目录，只回是文件夹的子项。 */
export async function listFolders(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  rawPath: string | undefined,
): Promise<{ entries: EntryShape[] } | Failure> {
  const listed = await listEntries(ctx, caller, projectId, rawPath);
  if (isFailure(listed)) return listed;
  return { entries: listed.entries.filter((entry) => entry.kind === "directory") };
}

/** 搜索时遇到的一个命中：绝对路径留给后面读 hasChildren，进结果的只有相对路径。 */
interface Hit {
  absolute: string;
  relative: string;
  kind: EntryKind;
  size: number;
  modifiedAt: Date;
}

/**
 * 搜索（规格 PD-36）：从工程目录起深度优先走一遍，每一层按列目录的次序读，名字（小写后）含这个词（小写后）的条目收进结果，
 * 收到第 searchLimit 加 1 个就停；回的结果再按列目录的规则排、至多 searchLimit 个。只搜文件名；不跟着链接走
 * （链接既不下钻也不报）。空词回空；工程目录还没建回空。
 */
export async function searchEntries(
  ctx: ProjectDocsContext,
  caller: Caller,
  projectId: string,
  query: string,
): Promise<EntryList | Failure> {
  if (!(await visible(ctx, caller, projectId))) return PROJECT_NOT_FOUND;
  const needle = query.toLowerCase();
  const limit = ctx.deps.tuning.searchLimit;
  const hits: Hit[] = [];
  if (needle !== "") {
    const root = await ctx.deps.files.resolveRead(projectId, "");
    if (root.ok) await descend(ctx, root.absolute, "", needle, limit, hits);
  }
  // 先按命中的次序截断（深度优先的先到先得），回出去的再按列目录的规则排。
  const shown = hits
    .slice(0, limit)
    .sort((a, b) =>
      compareChildren({ ...a, name: lastName(a.relative) }, { ...b, name: lastName(b.relative) }),
    );
  const entries = await Promise.all(
    shown.map(async (hit) =>
      toEntry(
        hit.relative,
        { kind: hit.kind, size: hit.size, modifiedAt: hit.modifiedAt },
        hit.kind === "directory" && (await ctx.deps.files.hasChildFolder(hit.absolute)),
      ),
    ),
  );
  return { entries, truncated: hits.length > shown.length };
}

const lastName = (relative: string): string => relative.slice(relative.lastIndexOf("/") + 1);

/** 一层：按列目录的次序读子项，命中的收下（链接跳过），然后逐个文件夹下钻。收满 limit 加 1 个就不再往下。 */
async function descend(
  ctx: ProjectDocsContext,
  absolute: string,
  relative: string,
  needle: string,
  limit: number,
  hits: Hit[],
): Promise<void> {
  const children = (await ctx.deps.files.children(absolute))
    .sort(compareChildren)
    .filter((child) => !child.link);
  for (const child of children) {
    if (hits.length > limit) return;
    if (!child.name.toLowerCase().includes(needle)) continue;
    hits.push({
      absolute: join(absolute, child.name),
      relative: relative === "" ? child.name : `${relative}/${child.name}`,
      kind: child.kind,
      size: child.size,
      modifiedAt: child.modifiedAt,
    });
  }
  for (const child of children) {
    if (hits.length > limit) return;
    if (child.kind !== "directory") continue;
    await descend(
      ctx,
      join(absolute, child.name),
      relative === "" ? child.name : `${relative}/${child.name}`,
      needle,
      limit,
      hits,
    );
  }
}
