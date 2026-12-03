import { randomUUID } from "node:crypto";
import { JOB_CANCELED, JOB_QUEUED } from "./events.ts";
import type { JobKind, JobRow, JobStatus, NewJob } from "./schema.ts";
import { removeFile, removeJobDir, jobFile, sizeOf } from "./staging.ts";
import { RETRY_SENTENCES, CANCEL_SENTENCES } from "./sentences.ts";
import { isoOrNull, type Caller, type DataJobsContext } from "./shared.ts";

/**
 * 清单、读一条、取消、重试、给预检的计数、开出一行排队的工单（设计 09「取消与重试」，2026-12-03 T-0089）。
 * 看不看得见只问 canSeeProject 一处（规格 DJ-59）：这里回 undefined 的，由处理函数按族翻成 404 或 403。
 * 每次改状态都是一条带条件的更新，对不上现状回「别人刚改了」（规格 DJ-41）。
 */

/** 接口上的一条工单（规格「几样形状」）：恰好十五个键，时间转成带时区的 ISO 8601，没有的时间是 null，没有的串是空串。 */
export interface DataJob {
  id: string;
  projectId: string;
  kind: JobKind;
  filename: string;
  status: JobStatus;
  size: number;
  declaredBytes: number;
  reason: string;
  params: Record<string, unknown> | null;
  createdById: string | null;
  attempt: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  serverName: string;
}

export function toJob(row: JobRow): DataJob {
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    filename: row.filename,
    status: row.status,
    size: row.size,
    declaredBytes: row.declaredBytes,
    reason: row.reason,
    params: row.params,
    createdById: row.createdById,
    attempt: row.attempt,
    createdAt: row.createdAt.toISOString(),
    startedAt: isoOrNull(row.startedAt),
    finishedAt: isoOrNull(row.finishedAt),
    serverName: row.serverName,
  };
}

/** 读一条调用者看得见的工单；不存在和看不见都回 undefined。 */
export async function ownJob(
  ctx: DataJobsContext,
  caller: Caller,
  jobId: string,
): Promise<JobRow | undefined> {
  const row = await ctx.deps.repo.byId(ctx.deps.db, jobId);
  if (row === undefined) return undefined;
  return (await ctx.deps.canSeeProject(caller, row.projectId)) ? row : undefined;
}

/** 读一条调用者看得见的工单（规格 DJ-04）；不存在和看不见都回 undefined。 */
export async function get(
  ctx: DataJobsContext,
  caller: Caller,
  jobId: string,
): Promise<JobRow | undefined> {
  return ownJob(ctx, caller, jobId);
}

/** 页面一族的清单（规格 DJ-24）：看不看得见按工程一条判定。 */
export async function listForProject(
  ctx: DataJobsContext,
  caller: Caller,
  projectId: string,
  settledLimit: number,
): Promise<JobRow[] | undefined> {
  if (!(await ctx.deps.canSeeProject(caller, projectId))) return undefined;
  return ctx.deps.repo.listForProject(ctx.deps.db, projectId, settledLimit);
}

/**
 * 开出一行排队的工单（设计 09 状态机的「（没有）→ 排队」）：整包收齐、分片收口、导出入队、重试之外的三样都从这里进。
 * 插行和发 queued 同一个事务（规格 DJ-62），提交之后叫醒一拍（规格 DJ-10、DJ-19、DJ-26）。
 */
export async function insertQueued(
  ctx: DataJobsContext,
  row: Omit<NewJob, "id" | "status" | "createdAt">,
  traceId: string | undefined,
  actorId: string | undefined,
): Promise<JobRow> {
  const { db, repo } = ctx.deps;
  const job = await db.transaction(async (tx) => {
    const inserted = await repo.insert(tx, {
      id: randomUUID(),
      status: "queued",
      createdAt: ctx.now(),
      ...row,
    });
    await ctx.emit(
      tx,
      JOB_QUEUED,
      inserted.id,
      {
        dataJobId: inserted.id,
        projectId: inserted.projectId,
        kind: inserted.kind,
        filename: inserted.filename,
        attempt: inserted.attempt,
        ...(actorId === undefined ? {} : { actorId }),
      },
      traceId,
    );
    return inserted;
  });
  ctx.wake();
  return job;
}

export type CancelResult =
  | { kind: "not_found" }
  | { kind: "rejected"; reason: "running" | "settled" }
  | { kind: "ok"; job: JobRow };

/**
 * 取消（规格 DJ-36 到 DJ-38、DJ-42）：一条带条件的更新，核对还是收件中或排队才改；回 0 行时按现状分两种 409。
 * 事务之后删暂存里的文件。收件中的取消：置已取消后立即试着删；还写着的那个流在收场时发现状态已不是收件中，
 * 关掉句柄再删一次（Windows 上开着句柄的文件删不掉）——它不再把状态改回排队。
 */
export async function cancel(
  ctx: DataJobsContext,
  caller: Caller,
  jobId: string,
  traceId: string,
): Promise<CancelResult> {
  const job = await ownJob(ctx, caller, jobId);
  if (job === undefined) return { kind: "not_found" };
  const { db, repo } = ctx.deps;
  const canceled = await db.transaction(async (tx) => {
    const row = await repo.transition(tx, job.id, ["receiving", "queued"], {
      status: "canceled",
      lastActorId: caller.id,
      finishedAt: ctx.now(),
    });
    if (row !== undefined) {
      await ctx.emit(
        tx,
        JOB_CANCELED,
        row.id,
        { dataJobId: row.id, projectId: row.projectId, kind: row.kind, actorId: caller.id },
        traceId,
      );
    }
    return row;
  });
  if (canceled === undefined) {
    return {
      kind: "rejected",
      reason: job.status === "running" ? "running" : "settled",
    };
  }
  await removeFile(jobFile(ctx.deps.stagingRoot, job.id, job.filename));
  return { kind: "ok", job: canceled };
}

export type RetryResult =
  | { kind: "not_found" }
  | { kind: "rejected"; reason: "not_retryable" | "staging_gone" }
  | { kind: "ok"; job: JobRow };

/**
 * 重试（规格 DJ-39、DJ-40）：只有失败或已取消的能重试；导入的暂存文件不在就回 staging_gone；
 * 过了就一条带条件的更新置回排队、清原因、尝试次数加一，事务里发 queued（带 actorId），叫醒一拍。
 * 重试走和第一次一样的派工、一样的契约。
 */
export async function retry(
  ctx: DataJobsContext,
  caller: Caller,
  jobId: string,
  traceId: string,
): Promise<RetryResult> {
  const job = await ownJob(ctx, caller, jobId);
  if (job === undefined) return { kind: "not_found" };
  if (job.status !== "failed" && job.status !== "canceled") {
    return { kind: "rejected", reason: "not_retryable" };
  }
  if (job.kind === "ingest") {
    const size = await sizeOf(jobFile(ctx.deps.stagingRoot, job.id, job.filename));
    if (size === undefined) return { kind: "rejected", reason: "staging_gone" };
  }
  const { db, repo } = ctx.deps;
  const requeued = await db.transaction(async (tx) => {
    const row = await repo.transition(tx, job.id, ["failed", "canceled"], {
      status: "queued",
      reason: "",
      attempt: job.attempt + 1,
      lastActorId: caller.id,
      startedAt: null,
      finishedAt: null,
      serverId: null,
      serverName: "",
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
          actorId: caller.id,
        },
        traceId,
      );
    }
    return row;
  });
  if (requeued === undefined) {
    // 读和写之间它被别人改了（另一条重试、清扫删了它）：按现状回，不再猜。
    return { kind: "rejected", reason: "not_retryable" };
  }
  ctx.wake();
  return { kind: "ok", job: requeued };
}

/** 给发布预检的只读查询（规格 DJ-76）：只数在跑的，按工程数，不看排队和收件中的。 */
export async function runningCount(ctx: DataJobsContext, projectId: string): Promise<number> {
  return ctx.deps.repo.runningCountFor(ctx.deps.db, projectId);
}

/** 取消被拒的那一句（规格 DJ-37、DJ-38）。 */
export function cancelSentence(reason: "running" | "settled"): string {
  return CANCEL_SENTENCES[reason];
}

/** 重试被拒的那一句（规格 DJ-39）。 */
export function retrySentence(reason: "not_retryable" | "staging_gone"): string {
  return reason === "staging_gone" ? RETRY_SENTENCES.stagingGone : RETRY_SENTENCES.notRetryable;
}

/** 清扫和收场共用：删一条工单在暂存里的整个目录（导入失败留的文件、导出留的成品都跟着没）。 */
export async function discardJobFiles(ctx: DataJobsContext, jobId: string): Promise<void> {
  await removeJobDir(ctx.deps.stagingRoot, jobId);
}
