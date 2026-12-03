import { writeFile } from "node:fs/promises";
import { ExecutorError } from "@nexus/servers";
import { JOB_FAILED, JOB_SUCCEEDED } from "./events.ts";
import type { JobRow } from "./schema.ts";
import {
  handoffDirOf,
  handoffFileOf,
  INGEST_PATH,
  EXPORT_PATH,
  exportRequestBody,
  ingestRequestBody,
  MKDIR_SCRIPT,
  REMOVE_SCRIPT,
  remoteCommand,
  STAT_SCRIPT,
  CALL_SCRIPT,
} from "./remote.ts";
import {
  JobFailure,
  KIND_LABEL,
  NO_ARTIFACT_SENTENCE,
  PLATFORM_STEP_SENTENCE,
  stepFailure,
  verdictOfCall,
  type StepName,
} from "./sentences.ts";
import { ensureJobDir, jobFile, removeFile, requestFile, sizeOf } from "./staging.ts";
import type { DataJobsContext } from "./shared.ts";

/**
 * 一条工单的步骤（设计 09「一条工单的步骤」的 ② 到 ⑨，2026-12-03 T-0089；规格 DJ-47 到 DJ-52、DJ-70、DJ-71）。
 * 一串 await，不留线程；每一步的远端命令都带着这条调用的中止信号和工单编号（当日志里的请求号）。
 * ② 到 ⑧ 里哪一步失败都走同一个收场：一个事务置失败（cause 按归族，reason 一句人话），发 failed。
 * 关停时（stopping）看到中止就直接返回，不写任何状态（规格 DJ-55）。
 */

/** 状态机从登记表手里拿到的东西（同发布模块的 FlightControl）。 */
export interface FlightControl {
  /** 四支脚本和两个传文件命令都带着它：平台关停时被中止。 */
  signal: AbortSignal;
  /** 平台是不是在关停。真的时候这条工单不再写任何状态。 */
  stopping(): boolean;
}

export async function runJob(
  ctx: DataJobsContext,
  job: JobRow,
  control: FlightControl,
): Promise<void> {
  try {
    await steps(ctx, job, control);
  } catch (err: unknown) {
    // 关停：命令被平台自己收掉了，这条工单的状态留给启动对账（规格 DJ-55）。
    if (control.stopping() || control.signal.aborted) return;
    // 没有专门一句的错（平台的库、文件系统出的）不说成是哪一步的服务器操作：原因只说平台自己的一步没有成，原文进日志。
    const failure =
      err instanceof JobFailure ? err : new JobFailure("unreachable", PLATFORM_STEP_SENTENCE);
    ctx.deps.log.warn({ dataJobId: job.id, cause: failure.cause, err }, "这条工单没有成");
    await failJob(ctx, job, failure.cause, failure.sentence);
  }
}

async function steps(ctx: DataJobsContext, job: JobRow, control: FlightControl): Promise<void> {
  const { deps } = ctx;
  const { executor, stagingRoot, tuning } = deps;
  const options = (timeoutMs: number) => ({ timeoutMs, signal: control.signal, traceId: job.id });
  /** 一步失败翻成带归族的人话。 */
  const step = async <T>(name: StepName, timeoutMs: number, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err: unknown) {
      throw stepFailure(name, err, timeoutMs);
    }
  };

  // 目标的连接档案和应用根目录：领单时核过，这里再取一遍（绑定、服务器随时可能被人改）。
  const target = await deps.deployedTarget(job.projectId);
  const connection =
    target === undefined ? undefined : await deps.servers.connectionOf(target.serverId);
  const facts = target === undefined ? undefined : await deps.servers.factsOf(target.serverId);
  if (
    target === undefined ||
    connection === undefined ||
    facts === undefined ||
    facts.appRoot === ""
  ) {
    throw new JobFailure(
      "unreachable",
      `${KIND_LABEL[job.kind]}的目标此刻不可达：绑定、连接档案或应用根目录变了`,
    );
  }
  const handoffDir = handoffDirOf(facts.appRoot, job.projectId, job.id);
  const handoffPath = handoffFileOf(handoffDir, job.filename);
  const requestPath = handoffFileOf(handoffDir, "request.json");
  const stagedLocal = jobFile(stagingRoot, job.id, job.filename);
  const cleanup = async (): Promise<void> => {
    try {
      await executor.run(
        connection,
        remoteCommand(REMOVE_SCRIPT, handoffDir),
        options(tuning.stepTimeoutMs),
      );
    } catch (err: unknown) {
      // 清交接目录失败只记日志：工单的结果不因它改（重试是同一条工单、同一个目录，会盖掉旧的）。
      if (!control.stopping()) ctx.report(job.id, err);
    }
  };
  /** ⑤ 没带回工程的确切回应就失败的不清交接目录（设计 09「失败之后」的例外）。 */
  let answered = false;
  const startedAt = ctx.now().getTime();

  try {
    // ② 备目录：交接目录；导出时 out_path 的父目录就是它，mkdir -p 三层不存在也成（规格 DJ-48）。
    await step("mkdir", tuning.stepTimeoutMs, () =>
      executor.run(
        connection,
        remoteCommand(MKDIR_SCRIPT, handoffDir),
        options(tuning.stepTimeoutMs),
      ),
    );
    // ③ 送文件（导入）。
    if (job.kind === "ingest") {
      await step("upload", tuning.transferTimeoutMs, () =>
        executor.upload(connection, stagedLocal, handoffPath, options(tuning.transferTimeoutMs)),
      );
    }
    // ④ 送请求体：本地写一份、传过去、本地那份删掉。导出的工单此刻暂存里还没有目录（没有文件要传），这里建出来。
    await ensureJobDir(stagingRoot, job.id);
    const body =
      job.kind === "ingest"
        ? ingestRequestBody(handoffPath, job.filename)
        : exportRequestBody(handoffPath, job.filename, job.params);
    await writeFile(requestFile(stagingRoot, job.id), body, "utf8");
    try {
      await step("request", tuning.stepTimeoutMs, () =>
        executor.upload(
          connection,
          requestFile(stagingRoot, job.id),
          requestPath,
          options(tuning.stepTimeoutMs),
        ),
      );
    } finally {
      await removeFile(requestFile(stagingRoot, job.id));
    }
    // ⑤ 调：在服务器上向回环上的工程数据接口发一次 POST；余量 10 秒盖过脚本自己的时限。
    const seconds = Math.round(tuning.callTimeoutMs / 1_000);
    const called = await executor
      .run(
        connection,
        remoteCommand(
          CALL_SCRIPT,
          String(target.port),
          job.kind === "ingest" ? INGEST_PATH : EXPORT_PATH,
          requestPath,
          String(seconds),
        ),
        options(tuning.callTimeoutMs + 10_000),
      )
      .then(
        (result) => ({ ok: true as const, stdout: result.stdout, err: undefined }),
        (err: unknown) => ({ ok: false as const, stdout: undefined, err }),
      );
    const verdict = verdictOfCall(called.err, called.stdout, job.kind, tuning.callTimeoutMs);
    answered = verdict.status !== undefined;
    // 工程回应的原文连同工单编号、状态码写平台的日志，永不进 reason、事件、回应（规格 DJ-05、DJ-51）。成功回应的正文平台不解析（DJ-70）。
    const entry = { dataJobId: job.id, status: verdict.status, body: verdict.body };
    if (verdict.failure === undefined) deps.log.debug?.(entry, "工程的接口回应了");
    else deps.log.warn(entry, "工程的接口没有给出成功的回应");
    if (verdict.failure !== undefined) throw verdict.failure;
    // ⑥ 看成品（导出）：不在或空 → no_artifact（规格 DJ-50）。
    let size = job.size;
    if (job.kind === "export") {
      try {
        await executor.run(
          connection,
          remoteCommand(STAT_SCRIPT, handoffPath),
          options(tuning.stepTimeoutMs),
        );
      } catch (err: unknown) {
        if (
          err instanceof ExecutorError &&
          err.kind === "remote_failed" &&
          (err.exitCode === 3 || err.exitCode === 4)
        ) {
          throw new JobFailure("no_artifact", NO_ARTIFACT_SENTENCE);
        }
        throw stepFailure("stat", err, tuning.stepTimeoutMs);
      }
      // ⑦ 取回：成品经执行器落进暂存，字节数记进 size。
      await step("download", tuning.transferTimeoutMs, () =>
        executor.download(connection, handoffPath, stagedLocal, options(tuning.transferTimeoutMs)),
      );
      size = (await sizeOf(stagedLocal)) ?? 0;
    }
    // ⑧ 清交接目录：成了也清（失败了、且工程给过确切回应的，在下面 catch 里清）。
    await cleanup();
    // ⑨ 收场：一个事务置完成，发 succeeded；导入的暂存文件在事务之后删（规格 DJ-49），导出的成品留着（DJ-50）。
    const durationMs = Math.max(0, ctx.now().getTime() - startedAt);
    const done = await ctx.deps.db.transaction(async (tx) => {
      const row = await ctx.deps.repo.transition(tx, job.id, ["running"], {
        status: "done",
        size,
        finishedAt: ctx.now(),
      });
      if (row !== undefined) {
        await ctx.emit(
          tx,
          JOB_SUCCEEDED,
          row.id,
          { dataJobId: row.id, projectId: row.projectId, kind: row.kind, size, durationMs },
          undefined,
        );
      }
      return row;
    });
    if (done !== undefined && job.kind === "ingest") await removeFile(stagedLocal);
  } catch (err: unknown) {
    // 导出失败且工程写了半个文件：交接路径上没有它；导入失败的暂存文件留着给重试（规格 DJ-52）。
    if (answered) await cleanup();
    throw err;
  }
}

/** 失败的收场：一个事务置失败、发 failed。对不上现状（已经不是在跑）就什么都不写。 */
async function failJob(
  ctx: DataJobsContext,
  job: JobRow,
  cause: JobFailure["cause"],
  sentence: string,
): Promise<void> {
  await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.deps.repo.transition(tx, job.id, ["running"], {
      status: "failed",
      reason: sentence,
      finishedAt: ctx.now(),
    });
    if (row !== undefined) {
      await ctx.emit(
        tx,
        JOB_FAILED,
        row.id,
        { dataJobId: row.id, projectId: row.projectId, kind: row.kind, cause },
        undefined,
      );
    }
    return row;
  });
}
