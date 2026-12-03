import { abort, append, begin, finish, probe } from "./sessions.ts";
import { enqueueExport, receiveWhole, type ReceiveInput, type ReceiveOutcome } from "./receive.ts";
import { download, type DownloadResult } from "./download.ts";
import {
  cancel,
  get,
  insertQueued,
  listForProject,
  retry,
  runningCount,
  type CancelResult,
  type RetryResult,
} from "./jobs.ts";
import { reconcileAtBoot } from "./reconcile.ts";
import { sweepNow, type SweepReport, type Sweeper } from "./sweeper.ts";
import type { JobRow } from "./schema.ts";
import type { AppendResult, FinishResult, SessionForbidden, SessionNotFound } from "./sessions.ts";
import type { Caller, DataJobsContext } from "./shared.ts";
import type { Handoff } from "./dispatch.ts";

/**
 * 门面，只做分派（设计 09「文件怎么分」的 service.ts，2026-12-03 T-0089）：路由处理函数、组合根只认它。
 * 业务在各用例文件；定时器在 dispatch.ts 和 sweeper.ts。这一行到 300 行是上限，超了就拆，不调限额。
 */

export interface DataJobsService {
  /** 页面一族的清单；看不见和不存在回 undefined。 */
  list(caller: Caller, projectId: string, settledLimit: number): Promise<JobRow[] | undefined>;
  /** 读一条；看不见和不存在回 undefined。 */
  get(caller: Caller, jobId: string): Promise<JobRow | undefined>;
  cancel(caller: Caller, jobId: string, traceId: string): Promise<CancelResult>;
  retry(caller: Caller, jobId: string, traceId: string): Promise<RetryResult>;
  /** 给发布预检的只读查询（规格 DJ-76）：只数在跑的。 */
  runningCount(projectId: string): Promise<number>;
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  bySlug(slug: string): Promise<{ id: string } | undefined>;
  visibleProjects(caller: Caller): Promise<ReadonlyArray<{ id: string; slug: string }>>;
  bySeq(seq: number): Promise<JobRow | undefined>;
  /** 兼容面的清单（规格 DJ-23）：这几个工程下的工单，新的在前，至多 limit 条。 */
  listVisible(projectIds: readonly string[], limit: number): Promise<JobRow[]>;
  /** 整包收件（兼容面）。 */
  receive(input: ReceiveInput): Promise<ReceiveOutcome>;
  /** 导出入队（兼容面）。 */
  enqueueExport(
    caller: Caller,
    input: {
      projectId: string;
      filename: string;
      params: Record<string, unknown> | null;
      traceId: string;
    },
  ): Promise<JobRow>;
  /** 开一行排队的工单（测试和平台内的场合）。 */
  enqueue(
    row: Parameters<typeof insertQueued>[1],
    traceId: string | undefined,
    actorId: string | undefined,
  ): Promise<JobRow>;
  sessions: {
    begin(
      caller: Caller,
      input: { projectId: string; filename: string; declaredBytes: number },
    ): Promise<string>;
    /** 探测；看不见这个会话的工程回 forbidden。 */
    probe(caller: Caller, sid: string): Promise<number | SessionNotFound | SessionForbidden>;
    append(
      caller: Caller,
      sid: string,
      offset: number,
      body: ReadableStream<Uint8Array> | null,
    ): Promise<AppendResult>;
    finish(
      caller: Caller,
      sid: string,
      size: number | undefined,
      traceId: string,
    ): Promise<FinishResult>;
    abort(caller: Caller, sid: string): Promise<boolean | SessionForbidden>;
  };
  /** 取件（两族共用）：看不见由处理函数先判。 */
  download(
    jobId: string,
    rangeHeader: string | undefined,
    signal: AbortSignal,
  ): Promise<DownloadResult>;
  /** 叫醒一拍。 */
  wake(): void;
  /** 听端口之前：对账一遍，清扫一轮并约下一轮，叫醒一拍（不等它跑完）。 */
  reconcileAtBoot(): Promise<{ handled: number; swept: SweepReport }>;
  sweepNow(): Promise<SweepReport>;
  /** 启动后看一眼：清扫的第一轮已经跑过，这里什么都不用约。 */
  start(): Promise<void>;
  /** 关停：先停派工器（清定时器、中止在途的调用），再停清扫。不改任何工单的状态。 */
  shutdown(): Promise<void>;
  /** 没有在跑的一拍、在途的工单、清扫那一轮时兑现。测试用它等，不睡固定时长。 */
  whenIdle(): Promise<void>;
  state(): { inFlight: number; stopping: boolean; scheduled: boolean; sweeping: boolean };
}

export function createDataJobsService(
  ctx: DataJobsContext,
  parts: { handoff: Handoff; sweeper: Sweeper },
): DataJobsService {
  const { db, repo } = ctx.deps;
  return {
    list: (caller, projectId, settledLimit) => listForProject(ctx, caller, projectId, settledLimit),
    get: (caller, jobId) => get(ctx, caller, jobId),
    cancel: (caller, jobId, traceId) => cancel(ctx, caller, jobId, traceId),
    retry: (caller, jobId, traceId) => retry(ctx, caller, jobId, traceId),
    runningCount: (projectId) => runningCount(ctx, projectId),
    canSeeProject: (caller, projectId) => ctx.deps.canSeeProject(caller, projectId),
    bySlug: (slug) => ctx.deps.bySlug(slug),
    visibleProjects: (caller) => ctx.deps.visibleProjects(caller),
    bySeq: (seq) => repo.bySeq(db, seq),
    listVisible: (projectIds, limit) => repo.listVisible(db, projectIds, limit),
    receive: (input) => receiveWhole(ctx, input),
    enqueueExport: (caller, input) => enqueueExport(ctx, caller, input),
    enqueue: (row, traceId, actorId) => insertQueued(ctx, row, traceId, actorId),
    sessions: {
      begin: (caller, input) => begin(ctx, caller, input),
      probe: (caller, sid) => probe(ctx, caller, sid),
      append: (caller, sid, offset, body) => append(ctx, caller, sid, offset, body),
      finish: (caller, sid, size, traceId) => finish(ctx, caller, sid, size, traceId),
      abort: (caller, sid) => abort(ctx, caller, sid),
    },
    download: (jobId, rangeHeader, signal) => download(ctx, jobId, rangeHeader, signal),
    wake: () => parts.handoff.wake(),
    async reconcileAtBoot() {
      const { handled } = await reconcileAtBoot(ctx);
      // 对完清扫一轮、约下一轮，然后叫醒一拍——不等它跑完（同队列的做法）。
      const swept = await parts.sweeper.start();
      parts.handoff.wake();
      return { handled, swept };
    },
    sweepNow: () => sweepNow(ctx),
    start: async () => undefined,
    async shutdown() {
      await parts.handoff.shutdown();
      await parts.sweeper.shutdown();
    },
    async whenIdle() {
      await parts.handoff.whenIdle();
      await parts.sweeper.whenIdle();
    },
    state: () => ({ ...parts.handoff.state(), sweeping: parts.sweeper.state().running }),
  };
}
