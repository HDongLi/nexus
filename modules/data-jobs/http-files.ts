import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

/**
 * 取件要的几样纯函数加一件流（设计 09「取件」，2026-12-03 T-0089；规格 DJ-30、DJ-31、DJ-32）。
 * Range 的解析、Content-Disposition 的拼法都是纯函数，表驱动的单元测试钉住；流式回是唯一碰文件系统的一件。
 */

/** 一块至多这么多（规格 DJ-30）。 */
export const CHUNK_BYTES = 64 * 1024;

export type RangeResult =
  /** 没给、或者不合形：当没给，回 200 全量（规格 DJ-31）。 */
  | { kind: "none" }
  /** end 含在内（Content-Range 的写法）。 */
  | { kind: "range"; start: number; end: number }
  /** 起点不小于总长：416（规格 DJ-31）。 */
  | { kind: "unsatisfiable" };

/**
 * `Range: bytes=start-end` → 206，正文是 start 到 end；`bytes=start-` 到末尾；起点不小于总长 → 416；
 * 别的写法（后缀的 `bytes=-N`、多个区间、不是 bytes 单位）当没给。end 超过总长按总长截（RFC 9110 允许）。
 * 纯函数。
 */
export function parseRange(header: string | undefined, total: number): RangeResult {
  if (header === undefined) return { kind: "none" };
  const matched = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (matched === null) return { kind: "none" };
  const [, rawStart, rawEnd] = matched;
  if (rawStart === undefined || rawStart === "") return { kind: "none" };
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start)) return { kind: "none" };
  if (start >= total) return { kind: "unsatisfiable" };
  if (rawEnd === "") return { kind: "range", start, end: total - 1 };
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return { kind: "none" };
  return { kind: "range", start, end: Math.min(end, total - 1) };
}

/** RFC 5987 的百分号编码：attr-char 之外的都编掉。encodeURIComponent 不管 `!'()*`，这里补上。 */
function encode5987(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * `Content-Disposition: attachment; filename="<ASCII 兜底>"; filename*=UTF-8''<百分号编码>`（规格 DJ-32，RFC 5987）。
 * ASCII 兜底把非 ASCII、引号、反斜杠换成下划线，空了用 download。纯函数。
 */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_").trim() || "download";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encode5987(filename)}`;
}

/** 206 的 `Content-Range: bytes start-end/总长`。 */
export function contentRange(start: number, end: number, total: number): string {
  return `bytes ${String(start)}-${String(end)}/${String(total)}`;
}

/**
 * 文件的一段接成网页的流：`createReadStream(path, { start, end, highWaterMark })`，一块至多 64 KiB，
 * 不整份进内存（规格 DJ-30）。客户端断开（请求的中止信号）就随手把读流关掉。
 * 文件在 stat 之后、打开之前没了，流出错——成品正在被清扫的那一瞬，不做别的。
 */
export function fileStream(
  path: string,
  start: number,
  end: number,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const source = createReadStream(path, { start, end, highWaterMark: CHUNK_BYTES });
  const stream = Readable.toWeb(source) as ReadableStream<Uint8Array>;
  signal.addEventListener(
    "abort",
    () => {
      source.destroy();
    },
    { once: true },
  );
  return stream;
}
