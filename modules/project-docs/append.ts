import { ownUpload } from "./begin.ts";
import type { UploadRow } from "./schema.ts";
import { sentences } from "./sentences.ts";
import {
  isFailure,
  missOf,
  type Failure,
  type Files,
  type ProjectDocsContext,
  type Caller,
} from "./shared.ts";

/**
 * 追加一片和一条记录的互斥链（规格 PD-16 到 PD-19；设计 10「一片怎么落盘」，2026-12-03 T-0091）。
 * 字节直接落在最终位置上：请求体的流读到一块（至多 64 KiB）就从 offset 起按位置写一块，背压靠写句柄的 Promise；
 * 内存里只有当前这一块和两个数。已收字节只在一片落定之后记——进程里的库不会看到半片。
 */

/** 一块至多这么多字节（设计 10 第 6 步）。 */
const BLOCK_BYTES = 64 * 1024;

/**
 * 一条记录一次只收一片（规格 PD-19）：进程内每条记录一条互斥链（Map<记录编号, Promise>），追加、收口、放弃都排在链上。
 * 两片同偏移同时到，后到的一片等前一片落定，再看到盘上字节数已经变了，回 409。链空了就从表里摘掉，不留。
 */
export interface UploadLocks {
  run<T>(uploadId: string, critical: () => Promise<T>): Promise<T>;
}

export function createUploadLocks(): UploadLocks {
  const tails = new Map<string, Promise<void>>();
  return {
    run(uploadId, critical) {
      const previous = tails.get(uploadId) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const turn = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => turn);
      tails.set(uploadId, tail);
      return (async () => {
        await previous;
        try {
          return await critical();
        } finally {
          release();
          if (tails.get(uploadId) === tail) tails.delete(uploadId);
        }
      })();
    },
  };
}

export interface ChunkInput {
  offset: number;
  replace: boolean;
  /** 请求体自己的字节流；没有请求体是 null（空文件那一片）。 */
  body: ReadableStream<Uint8Array> | null;
  /** Content-Length 头给了就先比一眼：声明就超的，一个字节都不读。 */
  contentLength: number | undefined;
}

export type ChunkResult = { size: number } | Failure;

/**
 * 追加一片：可见性、记录 → 快门 → 互斥 → 路径墙、核对、落盘、超限、收尾。
 * 2026-12-03 独立审查的观察（a）之后，快门排在路径墙之前：它只看一个头，不需要文件系统。被拒的那一片
 * （带长度就超的 413、偏移不符的 409）于是不建工程目录、不建上级目录、不建文件；流着写才发现超限的那一片，
 * 把这一次请求建出来的目录和文件收走，盘上同样回到请求之前的样子（规格 PD-06「第一次有人往里写时才建」）。
 */
export async function appendChunk(
  ctx: ProjectDocsContext,
  locks: UploadLocks,
  caller: Caller,
  projectId: string,
  uploadId: string,
  input: ChunkInput,
): Promise<ChunkResult> {
  // 1 可见性、记录不在、不是上传中、不属于这个工程 → 404
  const row = await ownUpload(ctx, caller, projectId, uploadId);
  if (isFailure(row)) return row;
  // 2 快门：Content-Length 头就超过一片的上限 → 413，一个字节都不读；此刻还没碰文件系统
  const limit = ctx.deps.tuning.chunkMaxBytes;
  if (input.contentLength !== undefined && input.contentLength > limit) {
    return { error: "too_large", limitBytes: limit };
  }
  // 3 互斥：排进这条记录的链；拿到才看盘
  return locks.run(uploadId, () => writeChunk(ctx, row, input, limit));
}

/** 一片被拒：这一次打开才建出来的空文件删掉，这一次解析才建出来的目录自下而上收走（只在空的时候）。 */
async function undoRejected(
  files: Files,
  absolute: string,
  createdFile: boolean,
  createdDirs: readonly string[],
): Promise<void> {
  if (createdFile) await files.discard(absolute);
  await files.removeEmptyDirs(createdDirs);
}

async function writeChunk(
  ctx: ProjectDocsContext,
  row: UploadRow,
  input: ChunkInput,
  limit: number,
): Promise<ChunkResult> {
  const { files, repo, db } = ctx.deps;
  const replace = input.replace && input.offset === 0;
  // 4 路径墙（读的解析，什么都不建）和核对：先看盘上这个位置现在是什么样，偏移对不上的那一片在这里就拒，目录一个不建
  const before = await files.resolveRead(row.projectId, row.path);
  if (!before.ok && before.reason !== "missing") return missOf(before.reason);
  const existing = before.ok ? await files.stat(before.absolute) : undefined;
  if (existing?.kind === "directory") {
    return { error: "path_invalid", message: sentences.pathInvalid.notFile };
  }
  if (!replace && (existing?.size ?? 0) !== input.offset) {
    return { error: "offset_mismatch", size: existing?.size ?? 0 };
  }
  // 5 路径墙（写的解析）：父目录不在就一并建出来；这一次请求建出来的目录记着，被拒时收走
  const resolved = await files.resolveWrite(row.projectId, row.path, "file");
  if (!resolved.ok) return missOf(resolved.reason);
  const absolute = resolved.absolute;
  const createdDirs = resolved.created ?? [];
  const handle = await files.openForWrite(absolute, { replace });
  // 拿到句柄再看一眼长度（认领之后别的请求动不了这个文件，这一句是保险）
  if (!replace && handle.size !== input.offset) {
    await handle.close();
    return { error: "offset_mismatch", size: handle.size };
  }
  // 这一片的起点：超限时截回这里；这次打开才建出来的文件超限就删掉，盘上回到打开之前的样子。
  const start = replace ? 0 : handle.size;
  let position = start;
  let over = false;
  let broken = false;
  // 6 落盘：读到一块就从 position 起按位置写；7 超限：停止读（不拆请求体的流），截回 start，回 413
  if (input.body !== null) {
    const reader = input.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let at = 0; at < value.byteLength; at += BLOCK_BYTES) {
          const block = value.subarray(at, Math.min(at + BLOCK_BYTES, value.byteLength));
          if (position - start + block.byteLength > limit) {
            over = true;
            break;
          }
          await handle.write(block, position);
          position += block.byteLength;
        }
        if (over) break;
      }
    } catch {
      // 流中途断了（客户端走了）：落了多少算多少，同样记已收，回 400（没人收这个回应）。
      broken = true;
    }
  }
  if (over) {
    await handle.truncate(start);
    await handle.close();
    await undoRejected(files, absolute, handle.created && start === 0, createdDirs);
    return { error: "too_large", limitBytes: limit };
  }
  await handle.close();
  // 8 收尾：记活动时刻和已收字节（一条带状态条件的 UPDATE；回 0 行是别的请求刚取消了它，盘上落了的字节归那条新上传处置）
  await repo.touch(db, row.id, position, ctx.now());
  return broken ? { error: "bad_request", message: sentences.bodyIncomplete } : { size: position };
}
