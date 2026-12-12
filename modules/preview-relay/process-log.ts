import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import type { PreviewLogTailView } from "./schemas.ts";

/**
 * 预览子进程旋转日志异步写入器、根路径脱敏与 UTF-8 安全尾读（PR-04、PR-11，2026-12-07；
 * 2026-12-12 从 process.ts 拆出以严守铁律 8 单文件 ≤ 400 行）。
 * 全程零 *Sync 调用（铁律 10）。
 */

export const PREVIEW_LOG_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_LOG_BYTES = 4 * 1024 * 1024;

export interface RotatingLogWriter {
  write(chunk: Buffer | string): void;
  flush(): Promise<void>;
}

/**
 * 异步旋转日志写入器：单份上限 2 MiB，超限轮转至 `<path>.1`；全程异步，写入串行化防乱序。
 * 待写队列超过 4 MiB 时丢弃超额段防止慢盘下内存暴涨，同时持续抽干子进程管道不阻塞。
 */
export function createRotatingLogWriter(
  logPath: string,
  maxFileBytes = PREVIEW_LOG_MAX_FILE_BYTES,
): RotatingLogWriter {
  let chain: Promise<void> = Promise.resolve();
  let initialized = false;
  let currentSize = 0;
  let pendingBytes = 0;
  let droppedNotice = false;

  const ensureInit = async (): Promise<void> => {
    if (initialized) return;
    initialized = true;
    await mkdir(dirname(logPath), { recursive: true });
    const info = await stat(logPath).catch(() => undefined);
    currentSize = info?.size ?? 0;
  };

  const appendOne = async (buf: Buffer): Promise<void> => {
    await ensureInit();
    let payload = buf;
    if (payload.byteLength > maxFileBytes) {
      payload = payload.subarray(payload.byteLength - maxFileBytes);
    }
    if (currentSize > 0 && currentSize + payload.byteLength > maxFileBytes) {
      await rename(logPath, `${logPath}.1`).catch(() => undefined);
      currentSize = 0;
    }
    await appendFile(logPath, payload);
    currentSize += payload.byteLength;
  };

  return {
    write(chunk) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.byteLength === 0) return;
      if (pendingBytes + buf.byteLength > MAX_PENDING_LOG_BYTES) {
        if (!droppedNotice) {
          droppedNotice = true;
          const marker = Buffer.from(
            "\n[nexus-preview] 日志输出过快，已略过部分缓冲内容\n",
            "utf8",
          );
          pendingBytes += marker.byteLength;
          chain = chain
            .then(() => appendOne(marker))
            .catch(() => undefined)
            .finally(() => {
              pendingBytes = Math.max(0, pendingBytes - marker.byteLength);
            });
        }
        return;
      }
      droppedNotice = false;
      pendingBytes += buf.byteLength;
      chain = chain
        .then(() => appendOne(buf))
        .catch(() => undefined)
        .finally(() => {
          pendingBytes = Math.max(0, pendingBytes - buf.byteLength);
        });
    },
    flush() {
      return chain;
    },
  };
}

/** 替换日志文本中的平台配置根路径（原始、resolved、正斜杠、JSON 双反斜杠四种形态，PR-04）。 */
export function redactLogText(text: string, roots: readonly string[]): string {
  if (text === "" || roots.length === 0) return text;
  const variants = new Set<string>();
  for (const root of roots) {
    if (!root || root.trim() === "") continue;
    const candidates = [root, resolvePath(root)];
    for (const candidate of candidates) {
      const stripped = candidate.replace(/[\\/]+$/, "");
      if (stripped.length < 2) continue;
      variants.add(stripped);
      variants.add(stripped.split("\\").join("/"));
      variants.add(stripped.split("/").join("\\"));
      variants.add(JSON.stringify(stripped).slice(1, -1));
    }
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  let out = text;
  for (const needle of ordered) {
    if (out.includes(needle)) out = out.replaceAll(needle, "<redacted-path>");
  }
  return out;
}

async function readFileTail(filePath: string, size: number, limit: number): Promise<Buffer> {
  const length = Math.min(size, limit);
  if (length <= 0) return Buffer.alloc(0);
  const offset = size - length;
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const res = await handle.read(buf, filled, length - filled, offset + filled);
      if (res.bytesRead === 0) break;
      filled += res.bytesRead;
    }
    return filled === length ? buf : buf.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/** 截断字节起点恰好落在多字节 UTF-8 中间时，丢弃前导续字节（0x80..0xBF）免得开头出乱码。 */
function decodeTailUtf8(buf: Buffer, wasSliced: boolean): string {
  if (!wasSliced || buf.length === 0) return buf.toString("utf8");
  let start = 0;
  while (start < buf.length && start < 4 && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

/** 异步尾读工程旋转日志并脱敏（PR-04、PR-11）。文件不存在回空串不报错。 */
export async function readPreviewLog(
  logPath: string,
  tailBytes: number,
  redactRoots: readonly string[],
): Promise<PreviewLogTailView> {
  const currentStat = await stat(logPath).catch(() => undefined);
  if (currentStat === undefined) {
    return { text: "", totalBytes: 0, truncated: false, updatedAt: null };
  }
  const backupPath = `${logPath}.1`;
  const backupStat = await stat(backupPath).catch(() => undefined);
  const backupSize = backupStat?.size ?? 0;
  const totalBytes = backupSize + currentStat.size;
  const truncated = totalBytes > tailBytes;

  let raw: Buffer;
  if (currentStat.size >= tailBytes) {
    raw = await readFileTail(logPath, currentStat.size, tailBytes);
  } else {
    const fromCurrent = await readFileTail(logPath, currentStat.size, currentStat.size);
    const remaining = tailBytes - fromCurrent.byteLength;
    const fromBackup =
      backupSize > 0 && remaining > 0
        ? await readFileTail(backupPath, backupSize, remaining)
        : Buffer.alloc(0);
    raw = fromBackup.byteLength > 0 ? Buffer.concat([fromBackup, fromCurrent]) : fromCurrent;
  }

  const decoded = decodeTailUtf8(raw, truncated);
  return {
    text: redactLogText(decoded, redactRoots),
    totalBytes,
    truncated,
    updatedAt: currentStat.mtime.toISOString(),
  };
}
