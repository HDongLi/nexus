import { z } from "zod";
import { FAILURE_CAUSES } from "./schema.ts";

/**
 * 数据工单模块发出的六个事件（规格「事件」一节的表，2026-12-03 T-0089；设计 09「事件」）。
 * source 是 data-jobs（规格勘误：驼峰的 dataJobs 过不了 moduleName 的形状闸），名字全是三段 data-jobs.job.*，
 * subject 一律是工单编号。payload 全是 strictObject：发出去之前先过形状（shared.ts 的上下文），多一个键当场抛——
 * 规格 DJ-61（不带路径、工程的原文、业务参数）靠这道闸保住。
 *
 * 由人触发的带 actorId 和该请求的 traceId（等于响应头的请求号）；派工器、清扫、启动对账发的两样都不带——
 * 不是带空串，是缺这个键（同发布模块）。清扫删记录不发事件（规格的六个里没有它）。
 */

export const JOB_QUEUED = "data-jobs.job.queued" as const;
export const JOB_STARTED = "data-jobs.job.started" as const;
export const JOB_SUCCEEDED = "data-jobs.job.succeeded" as const;
export const JOB_FAILED = "data-jobs.job.failed" as const;
export const JOB_CANCELED = "data-jobs.job.canceled" as const;
export const JOB_INTERRUPTED = "data-jobs.job.interrupted" as const;

const id = z.string().uuid();
const kind = z.enum(["ingest", "export"]);

/**
 * 工单进入排队：收齐、收口、导出入队、重试。四种场合都是人触发的，都带 actorId（规格「由人触发的写事件都带 actorId」）；
 * 形状上可省只防以后有平台自己开单的场合。重试时 attempt 大于 1。filename 是净化过的文件名，不带路径。
 */
export const jobQueuedPayload = z.strictObject({
  dataJobId: id,
  projectId: id,
  kind,
  filename: z.string(),
  attempt: z.number().int().min(1),
  actorId: id.optional(),
});

/** 派工器领单，置在跑。派工器发，不带 actorId、不带 traceId。 */
export const jobStartedPayload = z.strictObject({
  dataJobId: id,
  projectId: id,
  kind,
  attempt: z.number().int().min(1),
});

/** 完成：导入是工程回 200，导出是成品取回之后。size 在导入是已收的字节数、在导出是成品的大小；durationMs 从开始时刻算。 */
export const jobSucceededPayload = z.strictObject({
  dataJobId: id,
  projectId: id,
  kind,
  size: z.number().int().min(0),
  durationMs: z.number().int().min(0),
});

/** 失败：派工失败、收不全、收口后尺寸不符。cause 六者之一（规格事件表）。 */
export const jobFailedPayload = z.strictObject({
  dataJobId: id,
  projectId: id,
  kind,
  cause: z.enum(FAILURE_CAUSES),
});

/** 取消：置已取消。必有 actorId。 */
export const jobCanceledPayload = z.strictObject({
  dataJobId: id,
  projectId: id,
  kind,
  actorId: id,
});

/** 启动对账处置了一条在途的：outcome 是 requeued（在跑的回排队）或 failed（收件中的置失败）。对账发，不带 traceId。 */
export const jobInterruptedPayload = z.strictObject({
  dataJobId: id,
  projectId: id,
  kind,
  outcome: z.enum(["requeued", "failed"]),
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [JOB_QUEUED]: jobQueuedPayload,
  [JOB_STARTED]: jobStartedPayload,
  [JOB_SUCCEEDED]: jobSucceededPayload,
  [JOB_FAILED]: jobFailedPayload,
  [JOB_CANCELED]: jobCanceledPayload,
  [JOB_INTERRUPTED]: jobInterruptedPayload,
};

export type JobQueuedPayload = z.output<typeof jobQueuedPayload>;
export type JobStartedPayload = z.output<typeof jobStartedPayload>;
export type JobSucceededPayload = z.output<typeof jobSucceededPayload>;
export type JobFailedPayload = z.output<typeof jobFailedPayload>;
export type JobCanceledPayload = z.output<typeof jobCanceledPayload>;
export type JobInterruptedPayload = z.output<typeof jobInterruptedPayload>;
