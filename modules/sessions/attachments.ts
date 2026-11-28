import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AttachmentRow } from "./repo.ts";
import {
  ATTACHMENT_FILE_MAX_BYTES,
  ATTACHMENT_IMAGE_MAX_BYTES,
  ATTACHMENT_RETENTION_DAYS,
  type Caller,
  type ResolvedDeps,
  type SessionsContext,
} from "./shared.ts";

/**
 * 附件（设计 04「文件怎么分」）：上传（边读边拒、文件名取基本名）、自净（A-39…A-43）。
 * 文件在 DATA_DIR/attachments/<id><ext>，盘名不用原文件名：路径分隔符、引号、中文都进不了盘名；
 * 原名在 name 里按 A-41 原样保存。接口的 Attachment 四键里没有路径（A-39 的契约测试盯它）。
 */

/** 常见的图片扩展名（A-39：声明了图片类型、或扩展名在这些里面，kind 就是 image）。 */
const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".avif",
  ".ico",
]);

/** 边框和收尾的开销预算：multipart 的界、part 的头，几十字节到几百字节。 */
const FRAMING_SLACK_BYTES = 64 * 1024;
/** part 头部的上限：超了就不是正经的 multipart 上传。 */
const HEADER_LIMIT_BYTES = 16 * 1024;

export type UploadResult =
  | { kind: "ok"; attachment: AttachmentRow }
  | { kind: "not_found" }
  | { kind: "no_file" }
  | { kind: "empty_file" }
  | { kind: "too_large"; limitBytes: number };

export interface UploadRequest {
  caller: Caller;
  projectId: string;
  /** 请求体自己的字节流（不是读好的缓冲：A-40 要求边读边拒）。 */
  body: ReadableStream<Uint8Array> | null;
  /** Content-Type 头（里面带着 multipart 的 boundary）。 */
  contentType: string | undefined;
  /** Content-Length 头给了就先比一眼：声明就超的，一个字节都不读。 */
  contentLength: number | undefined;
}

function boundaryOf(contentType: string): string | undefined {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const value = match?.[1] ?? match?.[2];
  return value === undefined ? undefined : value.trim();
}

/** 文件名取基本名（A-41）：去掉任何路径，正着斜杠都算；其余按原样。 */
function basenameOf(filename: string): string {
  const stripped = filename.replaceAll("\\", "/").split("/").at(-1) ?? "";
  return stripped.replace(/^["']|["']$/g, "");
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0) return "";
  const ext = name.slice(index).toLowerCase();
  // 扩展名只留安全的样子：字母数字最多八个，别把「._tar.gz~$#」这类塞进盘名。
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

/**
 * 上传（A-39…A-41）：multipart 里恰好一个文件；图片 10 MB、其他 20 MB，超了在读的过程中就中止，
 * 被拒的不在盘上留文件；空文件 400。
 */
export async function uploadAttachment(
  ctx: SessionsContext,
  request: UploadRequest,
): Promise<UploadResult> {
  const { deps } = ctx;
  if (!(await deps.canSeeProject(request.caller, request.projectId))) {
    return { kind: "not_found" };
  }
  const boundary = request.contentType === undefined ? undefined : boundaryOf(request.contentType);
  if (request.body === null || boundary === undefined) return { kind: "no_file" };

  const cap = ATTACHMENT_FILE_MAX_BYTES + FRAMING_SLACK_BYTES;
  // 声明就超的（含界都要超）：一个字节都不读就拒（A-40 的快门）。
  if (request.contentLength !== undefined && request.contentLength > cap) {
    return { kind: "too_large", limitBytes: ATTACHMENT_FILE_MAX_BYTES };
  }

  const reader = request.body.getReader();
  let buffered = new Uint8Array(0);
  let headerEnd = -1;
  let declaredType = "";
  let filename = "";
  let limitBytes = ATTACHMENT_FILE_MAX_BYTES;
  let kind: "image" | "file" = "file";
  let contentStart = 0;

  const append = (chunk: Uint8Array): void => {
    const merged = new Uint8Array(buffered.length + chunk.length);
    merged.set(buffered);
    merged.set(chunk, buffered.length);
    buffered = merged;
  };
  const ascii = (from: number, to: number): string =>
    new TextDecoder("utf-8", { fatal: false }).decode(buffered.slice(from, to));

  try {
    // 头一段：攒到 part 头结束（\r\n\r\n），从 Content-Disposition 里拿文件名、Content-Type 里拿声明类型。
    while (headerEnd < 0) {
      const { done, value } = await reader.read();
      if (done) break;
      append(value);
      if (buffered.length > HEADER_LIMIT_BYTES + FRAMING_SLACK_BYTES) {
        return { kind: "no_file" };
      }
      const marker = [0x0d, 0x0a, 0x0d, 0x0a];
      outer: for (let i = 0; i + 3 < buffered.length; i++) {
        for (let j = 0; j < 4; j++) {
          if (buffered[i + j] !== marker[j]) continue outer;
        }
        headerEnd = i;
        break;
      }
    }
    if (headerEnd < 0) return { kind: "no_file" };
    const headerText = ascii(0, headerEnd);
    contentStart = headerEnd + 4;
    const disposition = /content-disposition:\s*([^\r\n]*)/i.exec(headerText)?.[1] ?? "";
    declaredType = (/content-type:\s*([^\r\n]*)/i.exec(headerText)?.[1] ?? "").trim();
    const nameMatch =
      /filename\*=(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(disposition) ??
      /filename="([^"]*)"/i.exec(disposition) ??
      /filename=([^;\r\n]+)/i.exec(disposition);
    filename = basenameOf(nameMatch === null ? "" : (nameMatch[1] ?? ""));
    if (filename === "") return { kind: "no_file" };
    const ext = extensionOf(filename);
    kind = declaredType.startsWith("image/") || IMAGE_EXTENSIONS.has(ext) ? "image" : "file";
    limitBytes = kind === "image" ? ATTACHMENT_IMAGE_MAX_BYTES : ATTACHMENT_FILE_MAX_BYTES;

    // 内容段：边读边数，过了上限立即中止、不再往下读，一个字节都不往盘上写（A-40）。
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      append(value);
      if (buffered.length - contentStart > limitBytes + FRAMING_SLACK_BYTES) {
        return { kind: "too_large", limitBytes };
      }
    }
  } finally {
    // 半路拒掉就取消底层流：连接上的剩余字节不必再进内存。
    await reader.cancel().catch(() => undefined);
  }

  // 收尾：去掉「\r\n--boundary--」的尾巴，剩下的才是文件内容。
  const closing = `\r\n--${boundary}`;
  const tail = findClosing(buffered, contentStart, closing);
  if (tail < 0) return { kind: "no_file" };
  const content = buffered.slice(contentStart, tail);
  if (content.length > limitBytes) return { kind: "too_large", limitBytes };
  if (content.length === 0) return { kind: "empty_file" };

  const id = randomUUID();
  const storedExt = extensionOf(filename);
  const storedPath = join(deps.dataDir, "attachments", `${id}${storedExt}`);
  // 先落盘再记库：库写不进去就把文件删掉，不留「有文件没记录」的孤儿（照工程模块 P-06 的规矩）。
  await mkdir(join(deps.dataDir, "attachments"), { recursive: true });
  await writeFile(storedPath, content);
  try {
    const attachment = await deps.repo.insertAttachment(deps.db, {
      id,
      projectId: request.projectId,
      name: filename,
      sizeBytes: content.length,
      kind,
      storedExt,
      createdAt: ctx.now(),
    });
    return { kind: "ok", attachment };
  } catch (err) {
    await rm(storedPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** 从 from 起找第一个「\r\n--boundary」的位置；找不到回 -1（不是正经收尾的上传）。 */
function findClosing(buffer: Uint8Array, from: number, closing: string): number {
  const needle = new TextEncoder().encode(closing);
  outer: for (let i = from; i + needle.length <= buffer.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (buffer[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** 附件文件在盘上的路径。只给本模块用：接口上没有路径这回事（A-39、A-42）。 */
export function attachmentPath(deps: ResolvedDeps, attachment: AttachmentRow): string {
  return join(deps.dataDir, "attachments", `${attachment.id}${attachment.storedExt}`);
}

/** 一轮自净（A-43）：删掉过期的附件文件和元数据。没人上传也照跑，不在任何请求的路上。 */
export async function cleanupAttachments(ctx: SessionsContext): Promise<{ removed: number }> {
  const { deps } = ctx;
  const cutoff = new Date(ctx.now().getTime() - ATTACHMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const expired = await deps.repo.attachmentsOlderThan(deps.db, cutoff);
  let removed = 0;
  for (const attachment of expired) {
    await rm(attachmentPath(deps, attachment), { force: true }).catch(() => undefined);
    await deps.repo.deleteAttachment(deps.db, attachment.id);
    removed += 1;
  }
  return { removed };
}
