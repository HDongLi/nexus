import type { UploadLocks } from "./append.ts";
import { ownUpload } from "./begin.ts";
import { FILE_UPLOADED } from "./events.ts";
import type { UploadRow } from "./schema.ts";
import type { EntryShape } from "./schemas.ts";
import { sentences, uploadReasons } from "./sentences.ts";
import {
  isFailure,
  locate,
  toEntry,
  type Caller,
  type Failure,
  type ProjectDocsContext,
} from "./shared.ts";

/**
 * 收口、放弃（规格 PD-20、PD-21；设计 10「五个动作」「状态机」，2026-12-03 T-0091）。两样都排在这条记录的互斥链上。
 * 每次改状态都是一条带条件的 UPDATE（仓储里）：回 0 行就是「别人刚改了」，照「这条上传已经结束」回 404（裁决 2）——
 * 放弃打到一条已完成的记录时尤其不能把它改成失败。
 */

export type FinishResult = { upload: UploadRow; entry: EntryShape } | Failure;

export async function finishUpload(
  ctx: ProjectDocsContext,
  locks: UploadLocks,
  caller: Caller,
  projectId: string,
  uploadId: string,
  /** 请求给的要比的长度；没给用开传申报的（规格 PD-20 勘误）。 */
  declared: number | undefined,
  traceId: string | undefined,
): Promise<FinishResult> {
  const row = await ownUpload(ctx, caller, projectId, uploadId);
  if (isFailure(row)) return row;
  return locks.run(uploadId, () => settleFinish(ctx, row, caller.id, declared, traceId));
}

async function settleFinish(
  ctx: ProjectDocsContext,
  row: UploadRow,
  actorId: string,
  declared: number | undefined,
  traceId: string | undefined,
): Promise<FinishResult> {
  // 盘上没有这个文件 → 404 同一个码（规格 PD-20）。路径上成了文件夹也是「没有这个文件」。
  const file = await locate(ctx, row.projectId, row.path, { kind: "file" });
  if (isFailure(file)) return file.error === "not_found" ? { error: "upload_not_found" } : file;
  const expected = declared ?? row.declaredBytes;
  const at = ctx.now();
  if (file.stat.size !== expected) {
    // 长度不等：置失败（原因带盘上和申报两个数），回 409；盘上的字节留着。
    const failed = await ctx.deps.repo.settle(
      ctx.deps.db,
      row.id,
      {
        status: "failed",
        reason: sentences.sizeMismatch(file.stat.size, expected),
        receivedBytes: file.stat.size,
      },
      at,
    );
    if (failed === undefined) return { error: "upload_not_found" };
    return { error: "size_mismatch", size: file.stat.size, declared: expected };
  }
  // 对上了：置完成、已收字节记成盘上大小，同一个事务发事件（规格 PD-45）。事件写不进去整段回滚，记录留在上传中。
  const settled = await ctx.deps.db.transaction(async (tx) => {
    const done = await ctx.deps.repo.settle(
      tx,
      row.id,
      { status: "done", reason: "", receivedBytes: file.stat.size },
      at,
    );
    if (done === undefined) return undefined;
    await ctx.emit(
      tx,
      FILE_UPLOADED,
      row.projectId,
      { projectId: row.projectId, uploadId: row.id, path: row.path, size: file.stat.size, actorId },
      traceId,
    );
    return done;
  });
  if (settled === undefined) return { error: "upload_not_found" };
  return { upload: settled, entry: toEntry(row.path, file.stat, false) };
}

/** 放弃：置失败，原因取调用者给的（没给写「客户端放弃」），盘上的字节留着，回这条记录。 */
export async function failUpload(
  ctx: ProjectDocsContext,
  locks: UploadLocks,
  caller: Caller,
  projectId: string,
  uploadId: string,
  error: string | undefined,
): Promise<{ upload: UploadRow } | Failure> {
  const row = await ownUpload(ctx, caller, projectId, uploadId);
  if (isFailure(row)) return row;
  const reason = error === undefined || error.trim() === "" ? uploadReasons.clientAbandoned : error;
  const settled = await locks.run(uploadId, () =>
    ctx.deps.repo.settle(ctx.deps.db, row.id, { status: "failed", reason }, ctx.now()),
  );
  return settled === undefined ? { error: "upload_not_found" } : { upload: settled };
}
