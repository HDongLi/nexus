import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * 暂存盘的布局（设计 09「暂存盘的布局」，2026-12-03 T-0089；规格 DJ-13、DJ-57）：
 *
 *   <暂存根>/jobs/<工单编号>/<文件名>        导入收下的文件（工程读走后删）、导出取回的成品（取走窗内留着）
 *   <暂存根>/jobs/<工单编号>/request.json    请求体文件：调工程前写、传过去、传完就删
 *   <暂存根>/sessions/<会话编号>/data        分片会话的数据文件（收口时改名挪走）
 *
 * 路径都由编号和净化过的文件名拼出来，净化后的文件名不含路径分隔符（规格 DJ-13），拼不出暂存根以外的位置。
 * 文件操作全是异步的（铁律 10）。删不掉（已经不在了）不算错：暂存盘不是事实源，丢了什么看工单的记录。
 */

/** 净化后是空的用它（规格 DJ-13）。 */
export const FALLBACK_NAME = "upload.bin";
/** 导出没给文件名时的缺省名（规格 DJ-26）。 */
export const DEFAULT_EXPORT_NAME = "export.zip";
/** 文件名至多这么多个码点（规格 DJ-13）。 */
export const FILENAME_MAX_CODEPOINTS = 255;
/** 请求体文件的名字（设计 09 术语「请求体文件」）。 */
export const REQUEST_FILE = "request.json";
/** 分片会话的数据文件的名字（规格 DJ-12）。 */
export const SESSION_DATA_FILE = "data";

/** 控制字符（含换行、制表符）：文件名里一个都不许有。 */
const CONTROL = /\p{Cc}/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID = /^[0-9a-f]{32}$/;

/**
 * 文件名净化（规格 DJ-13，纯函数）：只取最后一段（反斜杠也算分隔符），去掉首尾空白，不含控制字符，
 * 至多 255 个码点（一个四字节字符算一个）；净化后是空的、只剩点的、含控制字符的用 fallback。
 */
export function sanitizeFilename(raw: string | undefined, fallback = FALLBACK_NAME): string {
  if (raw === undefined) return fallback;
  const lastSegment = raw.split(/[\\/]/).pop() ?? "";
  const trimmed = lastSegment.trim();
  if (trimmed === "" || trimmed === "." || trimmed === ".." || CONTROL.test(trimmed))
    return fallback;
  return Array.from(trimmed).slice(0, FILENAME_MAX_CODEPOINTS).join("");
}

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

/** 新的会话编号：32 位十六进制（规格 DJ-12）。 */
export function newSessionId(): string {
  return randomUUID().replaceAll("-", "");
}

function checkedUuid(value: string, what: string): string {
  if (!UUID.test(value)) throw new Error(`${what}不合成式`);
  return value;
}

/** <暂存根>/jobs/<工单编号>/ */
export function jobDir(stagingRoot: string, jobId: string): string {
  return join(stagingRoot, "jobs", checkedUuid(jobId, "工单编号"));
}

/** <暂存根>/jobs/<工单编号>/<文件名>：导入收下的文件，或导出取回的成品。 */
export function jobFile(stagingRoot: string, jobId: string, filename: string): string {
  return join(jobDir(stagingRoot, jobId), sanitizeFilename(filename));
}

/** <暂存根>/jobs/<工单编号>/request.json */
export function requestFile(stagingRoot: string, jobId: string): string {
  return join(jobDir(stagingRoot, jobId), REQUEST_FILE);
}

/** <暂存根>/sessions/<会话编号>/ */
export function sessionDir(stagingRoot: string, sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error("会话编号不合成式");
  return join(stagingRoot, "sessions", sessionId);
}

/** <暂存根>/sessions/<会话编号>/data */
export function sessionDataFile(stagingRoot: string, sessionId: string): string {
  return join(sessionDir(stagingRoot, sessionId), SESSION_DATA_FILE);
}

/** 启动时把两个顶层目录建出来（配置项 DATA_JOBS_ROOT 的「启动时建出来」）。已在不算错。 */
export async function ensureStagingRoots(stagingRoot: string): Promise<void> {
  await mkdir(join(stagingRoot, "jobs"), { recursive: true });
  await mkdir(join(stagingRoot, "sessions"), { recursive: true });
}

/** 建出一条工单的目录；已在不算错。 */
export async function ensureJobDir(stagingRoot: string, jobId: string): Promise<string> {
  const dir = jobDir(stagingRoot, jobId);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** 建出一个会话的目录和一个 0 字节的 data 文件（规格 DJ-12）。 */
export async function ensureSessionData(stagingRoot: string, sessionId: string): Promise<string> {
  const file = sessionDataFile(stagingRoot, sessionId);
  await mkdir(sessionDir(stagingRoot, sessionId), { recursive: true });
  await writeFile(file, "");
  return file;
}

/** 文件的字节数；不在回 undefined。 */
export async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

/** 删一个文件；已经不在不算错（导入成功后清暂存、取消后清暂存都走它）。 */
export async function removeFile(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

/** 删一条工单的整个目录；已经不在不算错（清扫、取消、收不全都走它）。 */
export async function removeJobDir(stagingRoot: string, jobId: string): Promise<void> {
  await rm(jobDir(stagingRoot, jobId), { recursive: true, force: true }).catch(() => undefined);
}

/** 删一个会话的目录；已经不在不算错（收口、放弃、过期清扫都走它）。 */
export async function removeSessionDir(stagingRoot: string, sessionId: string): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return;
  await rm(sessionDir(stagingRoot, sessionId), { recursive: true, force: true }).catch(
    () => undefined,
  );
}

/**
 * 分片收口时的那一次改名（规格 DJ-19）：同一个文件系统上 rename，没有拷贝窗口。
 * 目标的目录由这里先建好（三层不存在也成）。改名失败就抛：调用方把刚建的目录删掉。
 */
export async function moveIntoJobDir(
  stagingRoot: string,
  sessionId: string,
  jobId: string,
  filename: string,
): Promise<string> {
  const target = jobFile(stagingRoot, jobId, filename);
  await mkdir(jobDir(stagingRoot, jobId), { recursive: true });
  await rename(sessionDataFile(stagingRoot, sessionId), target);
  return target;
}
