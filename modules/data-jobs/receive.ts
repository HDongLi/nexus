import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { JOB_FAILED, JOB_QUEUED } from "./events.ts";
import { insertQueued } from "./jobs.ts";
import type { JobRow } from "./schema.ts";
import { diskWriteSentence, CANCELED_WHILE_RECEIVING, shortReadSentence } from "./sentences.ts";
import { ensureJobDir, jobFile, removeJobDir } from "./staging.ts";
import type { Caller, DataJobsContext } from "./shared.ts";

/**
 * 整包收件（设计 09「收件（整包）」，2026-12-03 T-0089；规格 DJ-07 到 DJ-11）。
 *
 * 先开单（收件中，申报长度取 Content-Length，没有是 0），再把请求体一块一块落盘，背压靠写流的 drain，内存里只有当前一块；
 * 进度距上一次落库满 progressFlushMs 才写一次 size；收齐且长度对上才置排队（事务里发 queued），叫醒一拍；
 * 流出错或长度对不上置失败（事务里发 failed，cause short_read），事务之后删文件，不派。
 * 收件中不派（DJ-08）：派工器只领排队的。客户端已经走了就没人在乎回应；只关了写端的还读得到 400。
 */

export type ReceiveOutcome =
  | { kind: "ok"; job: JobRow }
  /** 收不全、写盘出错：工单已置失败，reason 是那句人话。 */
  | { kind: "failed"; job: JobRow; reason: string }
  /** 收件途中被人取消：工单是已取消，收下的字节没有入队。 */
  | { kind: "canceled"; job: JobRow };

export interface ReceiveInput {
  projectId: string;
  filename: string;
  /** 申报长度（Content-Length 解出来的；没有是 0）。 */
  declaredBytes: number;
  /** 请求体的字节流；没有请求体是 null。 */
  body: ReadableStream<Uint8Array> | null;
  actorId: string;
  traceId: string;
}

export async function receiveWhole(
  ctx: DataJobsContext,
  input: ReceiveInput,
): Promise<ReceiveOutcome> {
  const { db, repo, stagingRoot } = ctx.deps;
  // 1. 先开单。
  const jobId = randomUUID();
  const job = await repo.insert(db, {
    id: jobId,
    projectId: input.projectId,
    kind: "ingest",
    filename: input.filename,
    status: "receiving",
    declaredBytes: input.declaredBytes,
    createdById: input.actorId,
    createdAt: ctx.now(),
  });
  const path = jobFile(stagingRoot, job.id, job.filename);
  const fail = async (
    reason: string,
    cause: "short_read" | "unreachable",
  ): Promise<ReceiveOutcome> => {
    const failed = await db.transaction(async (tx) => {
      const row = await repo.transition(tx, job.id, ["receiving"], {
        status: "failed",
        reason,
        finishedAt: ctx.now(),
      });
      if (row !== undefined) {
        await ctx.emit(
          tx,
          JOB_FAILED,
          row.id,
          { dataJobId: row.id, projectId: row.projectId, kind: row.kind, cause },
          input.traceId,
        );
      }
      return row;
    });
    // 事务之后删暂存文件；工单已经被别人改了（取消）时也删——文件反正不要了。
    await removeJobDir(stagingRoot, job.id);
    return failed === undefined
      ? { kind: "canceled", job: (await repo.byId(db, job.id)) ?? job }
      : { kind: "failed", job: failed, reason };
  };
  const canceled = async (): Promise<ReceiveOutcome> => {
    await removeJobDir(stagingRoot, job.id);
    return { kind: "canceled", job: (await repo.byId(db, job.id)) ?? job };
  };

  // 2. 一块一块落盘。
  await ensureJobDir(stagingRoot, job.id);
  const sink = createWriteStream(path);
  let writeError: Error | undefined;
  sink.on("error", (err: Error) => {
    writeError = err;
  });
  let received = 0;
  let lastFlush = ctx.now().getTime();
  let streamError: unknown;
  let gone = false;
  try {
    if (input.body !== null) {
      for await (const chunk of input.body) {
        if (chunk.byteLength > 0) {
          if (!sink.write(chunk)) await once(sink, "drain");
          received += chunk.byteLength;
        }
        // 3. 进度：距上一次落库满间隔才写；写不上（已不是收件中）就是被人取消了。
        const now = ctx.now().getTime();
        if (now - lastFlush >= ctx.deps.tuning.progressFlushMs) {
          lastFlush = now;
          if (!(await repo.setProgress(db, job.id, received))) {
            gone = true;
            break;
          }
        }
      }
    }
  } catch (err: unknown) {
    streamError = err;
  }
  sink.end();
  await new Promise<void>((resolve) => sink.on("close", () => resolve()));

  // 写盘出错：文件名存不下说实话，其余说磁盘和目录（2026-12-03 审查 D-06）。
  if (writeError !== undefined) return fail(diskWriteSentence(writeError), "short_read");
  if (streamError !== undefined) {
    return fail(shortReadSentence(received, input.declaredBytes), "short_read");
  }
  if (gone) return canceled();
  // 4. 收齐：申报了长度就比已收，少了走收不全。
  if (input.declaredBytes > 0 && received !== input.declaredBytes) {
    return fail(shortReadSentence(received, input.declaredBytes), "short_read");
  }
  const current = await repo.byId(db, job.id);
  if (current?.status !== "receiving") return canceled();
  const done = await db.transaction(async (tx) => {
    const row = await repo.transition(tx, job.id, ["receiving"], {
      status: "queued",
      size: received,
    });
    if (row !== undefined) {
      await ctx.emit(
        tx,
        JOB_QUEUED,
        row.id,
        {
          dataJobId: row.id,
          projectId: row.projectId,
          kind: row.kind,
          filename: row.filename,
          attempt: row.attempt,
          actorId: input.actorId,
        },
        input.traceId,
      );
    }
    return row;
  });
  if (done === undefined) return canceled();
  ctx.wake();
  return { kind: "ok", job: done };
}

/** 给上传方的话：收件途中被取消。 */
export const canceledSentence = CANCELED_WHILE_RECEIVING;

/** 导出入队（规格 DJ-26、DJ-27）：一行排队的导出工单；params 已由处理函数剥掉 out_path、filename 并核过大小。 */
export async function enqueueExport(
  ctx: DataJobsContext,
  caller: Caller,
  input: {
    projectId: string;
    filename: string;
    params: Record<string, unknown> | null;
    traceId: string;
  },
): Promise<JobRow> {
  return insertQueued(
    ctx,
    {
      projectId: input.projectId,
      kind: "export",
      filename: input.filename,
      params: input.params,
      createdById: caller.id,
    },
    input.traceId,
    caller.id,
  );
}
