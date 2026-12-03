import type { paths } from "@nexus/api-client";
import type { Outcome } from "./api.ts";
import type { Explanation } from "./failure.ts";

type EntriesOk = NonNullable<
  paths["/api/v1/projects/{projectId}/docs/entries"]["get"]["responses"][200]
>["content"]["application/json"];
type TreeOk = NonNullable<
  paths["/api/v1/projects/{projectId}/docs/tree"]["get"]["responses"][200]
>["content"]["application/json"];
type SearchOk = NonNullable<
  paths["/api/v1/projects/{projectId}/docs/search"]["get"]["responses"][200]
>["content"]["application/json"];
type RemovedOk = NonNullable<
  paths["/api/v1/projects/{projectId}/docs/entries"]["delete"]["responses"][200]
>["content"]["application/json"];
type ContentOk = NonNullable<
  paths["/api/v1/projects/{projectId}/docs/content"]["get"]["responses"][200]
>["content"]["application/json"];
type BeganOk = NonNullable<
  paths["/api/v1/projects/{projectId}/docs/uploads"]["post"]["responses"][201]
>["content"]["application/json"];

/**
 * 工程文档页要用的形状和纯函数（设计 10「页面」，规格 PD-25 到 PD-56，2026-12-03 T-0092）。
 * 形状全部来自生成的契约（铁律 2），这里不手写接口路径和类型；发请求在 use-project-docs.ts 和组件里。
 * 地址字面量只有一处：下载是直链，用生成的 paths 类型钉住。
 */

/** 一个条目：恰好七个键（规格「几样形状」）。 */
export type DocEntry = NonNullable<EntriesOk>["entries"][number];
/** 列目录的成功回体：条目加「有没有截断」。 */
export type DocEntryList = NonNullable<EntriesOk>;
/** 子文件夹清单（给左边的树）。 */
export type DocFolderList = NonNullable<TreeOk>;
/** 搜索结果：条目加「有没有截断」。 */
export type DocSearchList = NonNullable<SearchOk>;
/** 删除的回体：种类、件数、字节数。 */
export type DocRemoved = NonNullable<RemovedOk>;
/** 读文本的回体。 */
export type DocContent = NonNullable<ContentOk>;
/** 上传记录：恰好十个键。 */
export type DocUploadRecord = NonNullable<BeganOk>["upload"];

/** 一片 8 MiB（规格 PD-51）。服务器的上限是 16 MiB，页面只用一半，留余量。 */
export const DOC_CHUNK_BYTES = 8 * 1024 * 1024;
/** 列目录至多回这么多项，多了截断（规格 PD-38 的缺省值，只用来给人说一句）。 */
export const DOC_ENTRY_LIMIT = 5000;
/** 搜索至多回这么多条（规格 PD-36）。 */
export const DOC_SEARCH_LIMIT = 200;
/** 文档根在面包屑和树上的名字。 */
export const DOC_ROOT_LABEL = "文档根";
/** 搜索框停多少毫秒再问（设计 10「页面」）。 */
export const DOC_SEARCH_DEBOUNCE_MS = 300;

/** 查询缓存键：都挂在 ["project-docs", 工程编号, …] 下，按前缀作废时一网打尽（上传收场、改名、删除之后）。 */
export const docsKeys = {
  root: (projectId: string): string[] => ["project-docs", projectId],
  location: (projectId: string): string[] => ["project-docs", projectId, "location"],
  entries: (projectId: string, path: string): string[] => [
    "project-docs",
    projectId,
    "entries",
    path,
  ],
  tree: (projectId: string, path: string): string[] => ["project-docs", projectId, "tree", path],
  search: (projectId: string, query: string): string[] => [
    "project-docs",
    projectId,
    "search",
    query,
  ],
  /**
   * 条目区、树和搜索结果的全部查询（不含位置）：一个文件传完、每一个改动之后作废这三个前缀。
   * 搜索结果也在里面（2026-12-04 独立审查 D-01）：搜索时条目区画的是结果清单，删掉、改名的行要从结果里跟着变（规格 PD-55）。
   */
  listing: (projectId: string): string[][] => [
    ["project-docs", projectId, "entries"],
    ["project-docs", projectId, "tree"],
    ["project-docs", projectId, "search"],
  ],
};

/**
 * 下载直链的地址模板，类型钉在生成的 paths 上：这条路由哪天从契约里改名或没了，这里编译不过
 * （同 api-client 里会话流地址的做法，设计 10「页面」的「下载」一行）。
 */
type DownloadPath = {
  [K in keyof paths]: K extends `${string}/docs/download` ? K : never;
}[keyof paths];
const DOWNLOAD_PATH: DownloadPath = "/api/v1/projects/{projectId}/docs/download";

/**
 * 下载的直链：`<a href>` 指向它，浏览器自己导航过去，文件名由服务器的 Content-Disposition 给（中文名留得住，规格 PD-33）。
 * 路径按查询串编码：斜杠、中文、空格都过百分号编码，服务器解回来就是原路径。
 */
export function downloadUrl(projectId: string, path: string): string {
  const base = DOWNLOAD_PATH.replaceAll("{projectId}", encodeURIComponent(projectId));
  return `${base}?path=${encodeURIComponent(path)}`;
}

/** 以 `text/` 起头的类型之外，几种明确的文本类型（设计 10「页面」的「看和改文本」）。服务器仍是权威：解不成 UTF-8 回 422。 */
const TEXT_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/sql",
]);

/** 这个条目给不给「编辑」：文本类（服务器按文件名猜的 mimeType）。 */
export function isTextDoc(mimeType: string): boolean {
  return mimeType.startsWith("text/") || TEXT_TYPES.has(mimeType);
}

/** 任意一种换行：CRLF、CR、LF（先匹配长的，CR 才不会被单独拆出来）。 */
const ANY_LINE_BREAK = /\r\n?|\n/g;

/**
 * 换行的归一：CRLF、CR 都当成 LF。浏览器里 textarea 的 value 把换行一律归一成 LF
 * （2026-12-03 T-0092 用 Chromium 实测：set 什么读回的都是 \n），所以「有没有改动」要按归一后的文本比，
 * 不然一个 CRLF 文件不改一个字也判成有改动（规格 PD-34、PD-35：换行原样）。
 */
export function normalizeDocText(text: string): string {
  return text.replace(ANY_LINE_BREAK, "\n");
}

/**
 * 保存时把多行框里的文本按原文件的换行风格写回去：原文件里有 CRLF 就写 CRLF，否则写 LF。
 * 多行框只看得出「有没有 CRLF」，看不出每一行原来是哪一种：两种混用的文件保存后统一成其中一种（对话框里用 lineEndingNote 说一句）。
 * BOM 不在这里管：它是正文的第一个字符，多行框里看不见但一直在，原样跟着回去。
 */
export function restoreDocLineEndings(draft: string, original: string): string {
  return draft.replace(ANY_LINE_BREAK, original.includes("\r\n") ? "\r\n" : "\n");
}

/**
 * 原文件的换行经页面保存后会不会变样：会变的回一句给对话框里说，不会变的回 null（规格 PD-34、PD-35 的勘误；
 * 2026-12-04 独立审查 D-05）。没有换行、或只有 LF 或只有 CRLF 的文件原样，一个字不改时一个字节不变；
 * 混用的统一成 CRLF（只要原文件里有一处 CRLF）或 LF，只有回车（CR）的统一成 LF——和 restoreDocLineEndings 是同一条规则。
 */
export function lineEndingNote(original: string): string | null {
  const rest = original.replaceAll("\r\n", "");
  const hasCrlf = rest.length !== original.length;
  const hasLf = rest.includes("\n");
  const hasCr = rest.includes("\r");
  const kinds = Number(hasCrlf) + Number(hasLf) + Number(hasCr);
  if (kinds === 0 || (kinds === 1 && !hasCr)) return null;
  if (!hasCrlf && kinds === 1) return "这个文件用的是只有回车的换行，保存后会统一成 LF。";
  return hasCrlf
    ? "这个文件里的换行符混用，保存后会统一成 CRLF。"
    : "这个文件里的换行符混用，保存后会统一成 LF。";
}

/** 拼一条相对路径：在文档根（空串）下就是名字本身。 */
export function joinDocPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/** 上一级文件夹：顶层的上一级是文档根（空串）。 */
export function parentOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut);
}

/** 最后一段的名字。 */
export function nameOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? path : path.slice(cut + 1);
}

/** 面包屑用的各级路径：从顶层到它自己。文档根不列（它没有路径）。 */
export function docPathAncestors(path: string): string[] {
  if (path === "") return [];
  const segments = path.split("/");
  return segments.map((_segment, index) => segments.slice(0, index + 1).join("/"));
}

/**
 * 拖进来或选到的文件的相对路径：反斜杠当 `/`（Windows 上某些来源给的是反斜杠），去掉首尾的斜杠。
 * 空段留着不管：它过不了服务器的路径墙，那一行会如实失败。
 */
export function relativePathOf(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * 按码点比大小（服务器「小写后的码点」的同一种排法）：`<`、`>` 在 UTF-16 的代理对上和码点次序不一致，
 * 这里逐码点比。只给 compareEntries 用。
 */
export function compareCodePoints(a: string, b: string): number {
  const mine = Array.from(a);
  const theirs = Array.from(b);
  const length = Math.min(mine.length, theirs.length);
  for (let index = 0; index < length; index++) {
    const left = mine[index]?.codePointAt(0) ?? 0;
    const right = theirs[index]?.codePointAt(0) ?? 0;
    if (left !== right) return left - right;
  }
  return mine.length - theirs.length;
}

/** 列目录的次序（规格 PD-25）：文件夹在前，各组按小写后的名字排，相同再按原名。页面只在做缓存增删时用它保持次序。 */
export function compareEntries(a: DocEntry, b: DocEntry): number {
  if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
  const lower = compareCodePoints(a.name.toLowerCase(), b.name.toLowerCase());
  return lower !== 0 ? lower : compareCodePoints(a.name, b.name);
}

/** 清单里接上一个条目（按路径认）：已有的原位换掉，新的按次序插进去。 */
export function upsertEntry(entries: readonly DocEntry[], next: DocEntry): DocEntry[] {
  const rest = entries.filter((entry) => entry.path !== next.path);
  return [...rest, next].sort(compareEntries);
}

/** 清单里摘掉一个条目（删了、移走了）。不在清单里就什么都不变。 */
export function withoutEntry(entries: readonly DocEntry[], path: string): DocEntry[] {
  return entries.filter((entry) => entry.path !== path);
}

/**
 * 文档根那一层的 404 不是失败，是空清单：工程目录要等第一次有人往里写才建出来（规格 PD-06），
 * 这之前列目录回 404，页面按「这个工程还没有文档」的空态处理（设计 10「落点」）。
 * 别处的 404 原样交回：当前文件夹被清掉那种由页面另说（「这个文件夹已经不在了」）。
 * 2026-12-04 端到端实弹：没过这一道时，新工程打开文档页是一张「取不到这一层的内容」的报错卡。
 */
export function rootMissingAsEmpty<T>(
  dir: string,
  listing: Outcome<T> | undefined,
  empty: T,
): Outcome<T> | undefined {
  if (listing === undefined || listing.ok || dir !== "" || listing.failure.code !== "not_found")
    return listing;
  return { ok: true, data: empty };
}

/** 条目挪了位置：旧路径的摘掉，新位置的接上。改名、移动、复制都走它（复制时旧路径的不在清单里，摘不掉正好）。 */
export function relocatedEntry(
  entries: readonly DocEntry[],
  from: string,
  next: DocEntry,
): DocEntry[] {
  return upsertEntry(withoutEntry(entries, from), next);
}

/** 文件夹的条目改一个键（比如 hasChildren）。不是它就原样。 */
export function patchedEntry(
  entries: readonly DocEntry[],
  path: string,
  patch: Partial<DocEntry>,
): DocEntry[] {
  return entries.map((entry) => (entry.path === path ? { ...entry, ...patch } : entry));
}

// ---- 上传清单的一行（队列 lib/project-docs-upload.ts 每次改它都换一个新的数组，React 的 useSyncExternalStore 靠引用认变化） ----

export type UploadStatus = "queued" | "uploading" | "waiting" | "skipped" | "done" | "failed";
/** 重名时的三个选择（规格 PD-52）。 */
export type UploadChoice = "overwrite" | "keep" | "skip";

export interface UploadItem {
  id: string;
  /** 目标相对路径。 */
  path: string;
  size: number;
  /** 已确认的字节：每片服务器收下才加（规格 PD-55 按已确认的字节算）。 */
  sent: number;
  status: UploadStatus;
  /** 等选择时盘上已有的字节数；其余时候是 0。 */
  existing: number;
  /** 选了覆盖：开传带覆盖旗、第一片截断。第一片落定就清。 */
  overwrite: boolean;
  /** 保留两者正在逐个探名字（2026-12-04 独立审查 D-02）：这时候这一行的三个按钮点不动，队列也不受理别的选择。 */
  probing: boolean;
  /** 这一片重试到第几次；0 是没在重试。 */
  retry: number;
  /** 失败的原因，常显；没有是 null。 */
  failure: Explanation | null;
  /** 一句处境（比如候选名字都占着），常显；没有是空串。 */
  note: string;
}

/** 拖进来或选到的一个文件：落在哪条相对路径上、多大、内容在哪。 */
export interface CollectedUpload {
  path: string;
  size: number;
  source: Blob;
}

/**
 * 收集函数（设计 10「从电脑上选」，裁决 6）：拖放和两个文件选择框都走它。
 * 拖进来的文件只有名字，落在 dir 下；选文件夹的输入框给的文件带 webkitRelativePath（相对那个文件夹），按它保持目录结构；
 * 按相对路径排好队（规格 PD-51）。不去重：同一路径再拖一次是人的意思（旧版把它吞掉是缺陷，规格 PD-14 的来源）。
 */
export function collectUploads(files: readonly File[], dir: string): CollectedUpload[] {
  return files
    .map((file) => {
      const relative = relativePathOf(
        file.webkitRelativePath === "" ? file.name : file.webkitRelativePath,
      );
      return { path: joinDocPath(dir, relative), size: file.size, source: file };
    })
    .filter((item) => nameOf(item.path) !== "")
    .sort((a, b) => compareCodePoints(a.path, b.path));
}

/** 已确认的百分比：按服务器收下的字节算；0 字节的文件传完前是 0。 */
export function uploadPercent(item: Pick<UploadItem, "size" | "sent">): number {
  if (item.size <= 0) return 0;
  return Math.min(100, Math.floor((item.sent / item.size) * 100));
}

/** 放弃时给服务器的原因至多 200 个码点（契约）。 */
const ABANDON_REASON_MAX = 200;

/** 放弃时给服务器的原因：最后一句错，至多 200 个码点（规格 PD-21）。 */
export function abandonReason(failure: Explanation): string {
  return Array.from(`${failure.title}：${failure.detail}`).slice(0, ABANDON_REASON_MAX).join("");
}
