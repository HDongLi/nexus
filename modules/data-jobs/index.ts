import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { toCompatEntry, stripPlatformKeys } from "./compat.ts";
import {
  compatAbortChunkSessionRoute,
  compatAppendChunkRoute,
  compatBeginChunkSessionRoute,
  compatCreateDataJobRoute,
  compatDownloadDataJobRoute,
  compatEnqueueExportRoute,
  compatFinishChunkSessionRoute,
  compatListDataJobsRoute,
  compatProbeChunkSessionRoute,
} from "./compat-routes.ts";
import { dataJobsErrorCodes } from "./codes.ts";
import { createHandoff, type Handoff } from "./dispatch.ts";
import { compatFailure, pageFailure, type DownloadResult } from "./download.ts";
import {
  cancelDataJobRoute,
  downloadDataJobRoute,
  getDataJobRoute,
  listDataJobsRoute,
  retryDataJobRoute,
} from "./routes.ts";
import type { JobRow } from "./schema.ts";
import {
  CANCELED_WHILE_RECEIVING,
  CHUNK_BROKEN_SENTENCE,
  CHUNK_TOO_LARGE_SENTENCE,
  FINISH_EMPTY_SENTENCE,
  FINISH_MOVE_FAILED_SENTENCE,
  FINISH_NO_FILE_SENTENCE,
  JOB_NOT_FOUND,
  OFFSET_MISMATCH_SENTENCE,
  PARAMS_TOO_LARGE,
  PROJECT_NOT_REGISTERED,
  SESSION_NOT_FOUND,
  finishMismatchSentence,
} from "./sentences.ts";
import { cancelSentence, retrySentence, toJob } from "./jobs.ts";
import type { AppendResult } from "./sessions.ts";
import { createDataJobsService, type DataJobsService } from "./service.ts";
import {
  createDataJobsContext,
  resolveDataJobsDeps,
  type Caller,
  type DataJobsDeps,
  PARAMS_MAX_BYTES,
} from "./shared.ts";
import { DEFAULT_EXPORT_NAME, FALLBACK_NAME, sanitizeFilename } from "./staging.ts";
import { createSweeper, type Sweeper } from "./sweeper.ts";

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去（设计 09「契约」）。
 * 两族路由共用同一份用例：兼容面只是一层翻译（compat.ts 的纯函数加这里几句翻话），成功体和状态码照旧契约，
 * 失败体是平台的统一形状（规格 DJ-65）。看不见：页面一族一律 404、一句「没有这个数据工单或工程」；兼容面一律 403 auth_forbidden。
 * 派工器和清扫在构造模块时建。
 */

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、派工器、清扫。 */
export interface DataJobsModule {
  bindings: readonly AnyRouteBinding[];
  service: DataJobsService;
  handoff: Handoff;
  sweeper: Sweeper;
}

const callerOf = (c: Context<AppEnv>): Caller => ({
  ...requireUser(c),
  groupIds: c.get("groupIds") ?? [],
});
const traceIdOf = (c: Context<AppEnv>): string => c.get("requestId");
const invalid = (c: Context<AppEnv>, message: string) => fail(c, 400, "invalid_request", message);
const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", JOB_NOT_FOUND);
const sessionNotFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", SESSION_NOT_FOUND);
const forbidden = (c: Context<AppEnv>) => fail(c, 403, "auth_forbidden", "没有这个工程的权限");
const jobJson = (c: Context<AppEnv>, row: JobRow) => c.json({ dataJob: toJob(row) }, 200);
/** 失败翻话（download.ts 给的码和句子）交回统一的失败体。 */
const refusal = (
  c: Context<AppEnv>,
  outcome: { status: ContentfulStatusCode; code: string; message: string },
) => fail(c, outcome.status, outcome.code, outcome.message);

/** 取件的回应：头照用例给的，正文是流。 */
function fileResponse(result: Extract<DownloadResult, { kind: "file" }>): Response {
  return new Response(result.stream as ReadableStream, {
    status: result.status,
    headers: result.headers,
  });
}

/** Content-Length 解成申报长度；没有或不是非负整数是 0（规格 DJ-07）。 */
function declaredLengthOf(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value.trim())) return 0;
  return Number(value.trim());
}

export function createDataJobsModule(deps: DataJobsDeps): DataJobsModule {
  const resolved = resolveDataJobsDeps(deps);
  const ctx = createDataJobsContext(resolved);
  const handoff = createHandoff(ctx);
  const sweeper = createSweeper(ctx);
  ctx.wake = () => handoff.wake();
  const service = createDataJobsService(ctx, { handoff, sweeper });

  /** 兼容面按短名换工程（规格 DJ-66）：没给、换不到 404；换到了再问看不看得见（DJ-58）→ 403 auth_forbidden。 */
  async function projectFor(
    c: Context<AppEnv>,
    slug: string | undefined,
  ): Promise<{ id: string; slug: string } | Response> {
    if (slug === undefined || slug === "") return fail(c, 404, "not_found", PROJECT_NOT_REGISTERED);
    const project = await service.bySlug(slug);
    if (project === undefined) return fail(c, 404, "not_found", PROJECT_NOT_REGISTERED);
    return (await service.canSeeProject(callerOf(c), project.id))
      ? { id: project.id, slug }
      : forbidden(c);
  }
  /** 整包收件和追加一片共用的两道：不是表单（契约 C001）、不是收件中的别的状态。 */
  const rejectForm = (c: Context<AppEnv>): Response | undefined =>
    c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data")
      ? invalid(c, "请求体要是文件的原始字节，不是表单")
      : undefined;
  /** 导出的业务参数：形状过了框架那一关，这里核大小（规格 DJ-28）并剥掉平台定的两个键（DJ-27）。 */
  const paramsOf = (
    c: Context<AppEnv>,
    raw: Record<string, unknown>,
  ): Record<string, unknown> | Response => {
    const declared = declaredLengthOf(c.req.header("content-length"));
    const measured = declared > 0 ? declared : Buffer.byteLength(JSON.stringify(raw), "utf8");
    if (measured > PARAMS_MAX_BYTES) return invalid(c, PARAMS_TOO_LARGE(PARAMS_MAX_BYTES));
    return stripPlatformKeys(raw);
  };

  return {
    service,
    handoff,
    sweeper,
    bindings: [
      // ---- 页面一族 ----
      bind(listDataJobsRoute, async (c) => {
        const jobs = await service.list(
          callerOf(c),
          c.req.valid("param").projectId,
          c.req.valid("query").limit ?? resolved.tuning.settledLimit,
        );
        return jobs === undefined ? notFound(c) : c.json({ dataJobs: jobs.map(toJob) }, 200);
      }),
      bind(getDataJobRoute, async (c) => {
        const job = await service.get(callerOf(c), c.req.valid("param").dataJobId);
        return job === undefined ? notFound(c) : jobJson(c, job);
      }),
      bind(downloadDataJobRoute, async (c) => {
        const job = await service.get(callerOf(c), c.req.valid("param").dataJobId);
        if (job === undefined) return notFound(c);
        const result = await service.download(job.id, c.req.header("range"), c.req.raw.signal);
        return result.kind === "file" ? fileResponse(result) : refusal(c, pageFailure(result));
      }),
      bind(cancelDataJobRoute, async (c) => {
        const result = await service.cancel(
          callerOf(c),
          c.req.valid("param").dataJobId,
          traceIdOf(c),
        );
        if (result.kind === "not_found") return notFound(c);
        if (result.kind === "rejected") {
          return fail(c, 409, dataJobsErrorCodes.notCancellable, cancelSentence(result.reason));
        }
        return jobJson(c, result.job);
      }),
      bind(retryDataJobRoute, async (c) => {
        const result = await service.retry(
          callerOf(c),
          c.req.valid("param").dataJobId,
          traceIdOf(c),
        );
        if (result.kind === "not_found") return notFound(c);
        if (result.kind === "rejected") {
          const code =
            result.reason === "staging_gone"
              ? dataJobsErrorCodes.stagingGone
              : dataJobsErrorCodes.notRetryable;
          return fail(c, 409, code, retrySentence(result.reason));
        }
        return jobJson(c, result.job);
      }),
      // ---- 兼容面九条（规格「外部契约（兼容）」）----
      bind(compatCreateDataJobRoute, async (c) => {
        const query = c.req.valid("query");
        const project = await projectFor(c, query.app);
        if (project instanceof Response) return project;
        const form = rejectForm(c);
        if (form !== undefined) return form;
        const outcome = await service.receive({
          projectId: project.id,
          filename: sanitizeFilename(query.filename, FALLBACK_NAME),
          declaredBytes: declaredLengthOf(c.req.header("content-length")),
          body: c.req.raw.body,
          actorId: callerOf(c).id,
          traceId: traceIdOf(c),
        });
        if (outcome.kind === "ok")
          return c.json({ ok: true, job: outcome.job.seq, size: outcome.job.size }, 200);
        return invalid(c, outcome.kind === "failed" ? outcome.reason : CANCELED_WHILE_RECEIVING);
      }),
      bind(compatListDataJobsRoute, async (c) => {
        const query = c.req.valid("query");
        const caller = callerOf(c);
        const limit = query.limit ?? resolved.tuning.compatLimit;
        let jobs: JobRow[];
        let slugs: ReadonlyArray<{ id: string; slug: string }>;
        if (query.app !== undefined) {
          const project = await projectFor(c, query.app);
          if (project instanceof Response) return project;
          slugs = [project];
        } else {
          slugs = await service.visibleProjects(caller);
        }
        jobs =
          limit <= 0
            ? []
            : await service.listVisible(
                slugs.map((item) => item.id),
                limit,
              );
        const appOf = new Map(slugs.map((item) => [item.id, item.slug]));
        return c.json(
          { jobs: jobs.map((row) => toCompatEntry(row, appOf.get(row.projectId) ?? "")) },
          200,
        );
      }),
      bind(compatEnqueueExportRoute, async (c) => {
        const query = c.req.valid("query");
        const project = await projectFor(c, query.app);
        if (project instanceof Response) return project;
        const params = paramsOf(c, c.req.valid("json") ?? {});
        if (params instanceof Response) return params;
        const job = await service.enqueueExport(callerOf(c), {
          projectId: project.id,
          filename: sanitizeFilename(query.filename, DEFAULT_EXPORT_NAME),
          params,
          traceId: traceIdOf(c),
        });
        return c.json({ ok: true, job: job.seq }, 200);
      }),
      bind(compatDownloadDataJobRoute, async (c) => {
        const raw = c.req.valid("param").job;
        if (!/^\d+$/.test(raw)) return notFound(c);
        const job = await service.bySeq(Number(raw));
        if (job === undefined) return notFound(c);
        if (!(await service.canSeeProject(callerOf(c), job.projectId))) return forbidden(c);
        const result = await service.download(job.id, c.req.header("range"), c.req.raw.signal);
        return result.kind === "file" ? fileResponse(result) : refusal(c, compatFailure(result));
      }),
      bind(compatBeginChunkSessionRoute, async (c) => {
        const query = c.req.valid("query");
        const project = await projectFor(c, query.app);
        if (project instanceof Response) return project;
        const sid = await service.sessions.begin(callerOf(c), {
          projectId: project.id,
          filename: sanitizeFilename(query.filename, FALLBACK_NAME),
          declaredBytes: query.size ?? 0,
        });
        return c.json({ ok: true, sid, offset: 0 }, 200);
      }),
      bind(compatProbeChunkSessionRoute, async (c) => {
        const sid = c.req.valid("query").sid;
        const size =
          sid === undefined
            ? { kind: "not_found" }
            : await service.sessions.probe(callerOf(c), sid);
        if (typeof size === "object" && size.kind === "forbidden") return forbidden(c);
        return typeof size === "number" ? c.json({ ok: true, size }, 200) : sessionNotFound(c);
      }),
      bind(compatAppendChunkRoute, async (c) => {
        const query = c.req.valid("query");
        const form = rejectForm(c);
        if (form !== undefined) return form;
        const result: AppendResult =
          query.sid === undefined
            ? { kind: "not_found" }
            : await service.sessions.append(callerOf(c), query.sid, query.offset, c.req.raw.body);
        switch (result.kind) {
          case "ok":
            return c.json({ ok: true, size: result.size }, 200);
          case "not_found":
            return sessionNotFound(c);
          case "forbidden":
            return forbidden(c);
          case "mismatch":
            return fail(
              c,
              409,
              dataJobsErrorCodes.chunkOffsetMismatch,
              OFFSET_MISMATCH_SENTENCE(result.onDisk),
            );
          case "too_large":
            return fail(
              c,
              413,
              dataJobsErrorCodes.chunkTooLarge,
              CHUNK_TOO_LARGE_SENTENCE(resolved.tuning.chunkMaxBytes),
            );
          case "broken":
            return fail(c, 400, "invalid_request", CHUNK_BROKEN_SENTENCE, { size: result.size });
        }
      }),
      bind(compatFinishChunkSessionRoute, async (c) => {
        const query = c.req.valid("query");
        if (query.sid === undefined) return sessionNotFound(c);
        const result = await service.sessions.finish(
          callerOf(c),
          query.sid,
          query.size,
          traceIdOf(c),
        );
        switch (result.kind) {
          case "ok":
            return c.json({ ok: true, job: result.job.seq, size: result.job.size }, 200);
          case "not_found":
            return sessionNotFound(c);
          case "forbidden":
            return forbidden(c);
          case "mismatch":
            return invalid(c, finishMismatchSentence(result.onDisk, result.declared));
          case "empty":
            return invalid(c, FINISH_EMPTY_SENTENCE);
          case "no_file":
            return invalid(c, FINISH_NO_FILE_SENTENCE);
          case "move_failed":
            return invalid(c, FINISH_MOVE_FAILED_SENTENCE);
        }
      }),
      bind(compatAbortChunkSessionRoute, async (c) => {
        const sid = c.req.valid("query").sid;
        if (sid === undefined) return sessionNotFound(c);
        const aborted = await service.sessions.abort(callerOf(c), sid);
        if (typeof aborted === "object") return forbidden(c);
        return aborted ? c.json({ ok: true }, 200) : sessionNotFound(c);
      }),
    ],
  };
}

// ---- 出口：组合根、测试、契约测试要用的 ----
export { dataJobsContract } from "./routes.ts";
export { dataJobsCompatContract } from "./compat-routes.ts";
export { dataJobsErrorCodes } from "./codes.ts";
export { DEFAULT_TUNING, PARAMS_MAX_BYTES } from "./shared.ts";
export { ensureStagingRoots, sanitizeFilename } from "./staging.ts";
export type {
  Caller,
  DataJobsDeps,
  DataJobsLog,
  DataJobsTuning,
  DeployedTarget,
} from "./shared.ts";
export { createDataJobsRepo } from "./repo.ts";
export type { DataJobsRepo, JobRepo, JobPatch, SessionRepo } from "./repo.ts";
export { dataJobs, dataJobSessions } from "./schema.ts";
export type { JobRow, JobStatus, JobKind, SessionRow, FailureCause } from "./schema.ts";
export {
  JOB_QUEUED,
  JOB_STARTED,
  JOB_SUCCEEDED,
  JOB_FAILED,
  JOB_CANCELED,
  JOB_INTERRUPTED,
  payloadSchemas,
} from "./events.ts";
export type { DataJobsService } from "./service.ts";
export type { DataJob } from "./jobs.ts";
export { dataJobSchema, dataJobKindSchema, dataJobStatusSchema } from "./schemas.ts";
export {
  CALL_SCRIPT,
  EXPORT_PATH,
  INGEST_PATH,
  MKDIR_SCRIPT,
  REMOVE_SCRIPT,
  STAT_SCRIPT,
  SCRIPTS,
  handoffDirOf,
  remoteCommand,
  scriptOf,
} from "./remote.ts";
export { createFakeHandoffExecutor } from "./testing/fake-handoff.ts";
export type { FakeHandoff, FakeHandoffOptions } from "./testing/fake-handoff.ts";
export { createProjectServer, underRoot } from "./testing/project-server.ts";
export type {
  ProjectBehavior,
  ProjectCall,
  ProjectServer,
  ProjectServerOptions,
} from "./testing/project-server.ts";
export { emitThroughGate } from "./testing/shape-gate.ts";
