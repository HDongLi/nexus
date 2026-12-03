import { describe, expect, it } from "vitest";
import { eventName } from "@nexus/contracts";
import {
  JOB_CANCELED,
  JOB_FAILED,
  JOB_INTERRUPTED,
  JOB_QUEUED,
  JOB_STARTED,
  JOB_SUCCEEDED,
  jobCanceledPayload,
  jobFailedPayload,
  jobInterruptedPayload,
  jobQueuedPayload,
  jobStartedPayload,
  jobSucceededPayload,
  payloadSchemas,
} from "./events.ts";
import { DEFAULT_TUNING, PARAMS_MAX_BYTES } from "./shared.ts";

/**
 * 六个事件的形状（规格 DJ-60、DJ-61）和调参的缺省值表（设计 09「配置」）。不碰数据库。
 */

const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
const project = "1f0e0d0c-0b0a-4908-8706-050403020101";
const base = { dataJobId: id, projectId: project, kind: "ingest" as const };

describe("六个事件", () => {
  it("六个名字都过 eventName，source 是 data-jobs", () => {
    for (const name of [
      JOB_QUEUED,
      JOB_STARTED,
      JOB_SUCCEEDED,
      JOB_FAILED,
      JOB_CANCELED,
      JOB_INTERRUPTED,
    ]) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.startsWith("data-jobs.")).toBe(true);
    }
    expect(Object.keys(payloadSchemas)).toHaveLength(6);
  });

  it("payload 全是严格对象：多一个键不通过；由人触发的可带 actorId，派工器发的不带", () => {
    expect(jobQueuedPayload.safeParse({ ...base, filename: "a.pdf", attempt: 1 }).success).toBe(
      true,
    );
    expect(
      jobQueuedPayload.safeParse({ ...base, filename: "a.pdf", attempt: 2, actorId: id }).success,
    ).toBe(true);
    expect(
      jobQueuedPayload.safeParse({ ...base, filename: "a.pdf", attempt: 1, path: "/x" }).success,
    ).toBe(false);
    expect(jobStartedPayload.safeParse({ ...base, attempt: 1 }).success).toBe(true);
    expect(jobStartedPayload.safeParse({ ...base, attempt: 1, actorId: id }).success).toBe(false);
    expect(jobStartedPayload.safeParse({ ...base, attempt: 1, traceId: "t" }).success).toBe(false);
    expect(jobSucceededPayload.safeParse({ ...base, size: 10, durationMs: 5 }).success).toBe(true);
    expect(jobSucceededPayload.safeParse({ ...base, size: 10 }).success).toBe(false);
  });

  it("failed 的 cause 六者之一；interrupted 的 outcome 两种；canceled 必带 actorId", () => {
    for (const cause of [
      "not_connected",
      "bad_response",
      "timeout",
      "unreachable",
      "no_artifact",
      "short_read",
    ])
      expect(jobFailedPayload.safeParse({ ...base, cause }).success, cause).toBe(true);
    expect(jobFailedPayload.safeParse({ ...base, cause: "other" }).success).toBe(false);
    for (const outcome of ["requeued", "failed"])
      expect(jobInterruptedPayload.safeParse({ ...base, outcome }).success).toBe(true);
    expect(
      jobInterruptedPayload.safeParse({ ...base, outcome: "requeued", actorId: id }).success,
    ).toBe(false);
    expect(jobCanceledPayload.safeParse({ ...base, actorId: id }).success).toBe(true);
    expect(jobCanceledPayload.safeParse({ ...base }).success).toBe(false);
  });
});

describe("调参的缺省值表（设计 09「配置」；规格「未确定」的初值）", () => {
  it("照表", () => {
    expect(DEFAULT_TUNING).toEqual({
      tickMs: 1_000,
      concurrency: 1,
      callTimeoutMs: 30 * 60_000,
      transferTimeoutMs: 10 * 60_000,
      stepTimeoutMs: 30_000,
      chunkMaxBytes: 1024 * 1024,
      progressFlushMs: 5_000,
      sessionIdleMs: 12 * 60 * 60_000,
      settledTtlMs: 24 * 60 * 60_000,
      settledKeep: 500,
      sweepIntervalMs: 60 * 60_000,
      shutdownWaitMs: 2_000,
      settledLimit: 50,
      settledLimitMax: 200,
      compatLimit: 100,
    });
    expect(PARAMS_MAX_BYTES).toBe(16 * 1024);
  });
});
