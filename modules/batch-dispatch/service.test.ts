import type { EmitInput } from "@nexus/event-log";
import type { EnqueueInternalInput, EnqueueResult, TaskRow } from "@nexus/queue";
import { describe, expect, it } from "vitest";
import { BATCH_BLOCKED, BATCH_SUBMITTED } from "./events.ts";
import { BATCH_DISPATCH_SOURCE } from "./schemas.ts";
import { createBatchDispatchService } from "./service.ts";
import { resolveBatchDispatchDeps, type Caller } from "./shared.ts";

const P1 = "10000000-0000-4000-8000-000000000001";
const P2 = "10000000-0000-4000-8000-000000000002";
const P3 = "10000000-0000-4000-8000-000000000003";
const P4 = "10000000-0000-4000-8000-000000000004";
const CALLER: Caller = {
  id: "40000000-0000-4000-8000-000000000001",
  isAdmin: false,
  groupIds: ["50000000-0000-4000-8000-000000000001"],
};

function fakeTask(projectId: string, overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: `20000000-0000-4000-8000-${projectId.slice(-12)}`,
    projectId,
    text: "正文",
    priority: "low",
    pinnedAt: null,
    status: "queued",
    reason: "",
    createdById: CALLER.id,
    source: BATCH_DISPATCH_SOURCE,
    dedupeKey: null,
    attempt: 1,
    sandboxId: null,
    mergeCommit: null,
    createdAt: new Date("2026-12-07T08:00:00.000Z"),
    dispatchedAt: null,
    finishedAt: null,
    dispatchStartedAt: null,
    dispatchFailures: 0,
    idleSince: null,
    receiptSeq: 0,
    conflictRounds: 0,
    mergeFailures: 0,
    waitingSeq: null,
    waitingReceiptSeq: null,
    disposeSandboxId: null,
    disposedAt: null,
    enqueueSeq: 1,
    ...overrides,
  };
}

describe("createBatchDispatchService 用例分支（BD-05..BD-10）", () => {
  it("全部工程被安检拦截返回 blocked 并发 BATCH_BLOCKED（不含 text）", async () => {
    const events: EmitInput[] = [];
    const calls: EnqueueInternalInput[] = [];
    const service = createBatchDispatchService(
      resolveBatchDispatchDeps({
        eventLog: {
          async emit(input) {
            events.push(input);
            return { id: 1, ...input, occurredAt: input.occurredAt ?? "" };
          },
        },
        canSeeProject: async () => true,
        queue: {
          async enqueueInternal(input) {
            calls.push(input);
            return { kind: "blocked", hits: [{ type: "credential_exfil", count: 1 }] };
          },
        },
      }),
    );

    const result = await service.dispatch(
      CALLER,
      { projectIds: [P1, P2], text: "含密钥正文" },
      "req-block-1",
    );
    expect(result).toEqual({
      kind: "blocked",
      hits: [{ type: "credential_exfil", count: 1 }],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      priority: "low",
      source: BATCH_DISPATCH_SOURCE,
      createdById: CALLER.id,
      traceId: "req-block-1",
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(BATCH_BLOCKED);
    expect(events[0]?.traceId).toBe("req-block-1");
    expect(JSON.stringify(events[0]?.payload)).not.toContain("含密钥正文");
  });

  it("混合可见/不可见/脱敏/判重/单工程抛错时隔离执行并照常回 ok；审计写失败仅记日志不推翻 200", async () => {
    const errors: Array<{ info: Record<string, unknown>; message: string }> = [];
    const service = createBatchDispatchService(
      resolveBatchDispatchDeps({
        eventLog: {
          async emit() {
            throw new Error("审计事件写入临时不可用");
          },
        },
        canSeeProject: async (_caller, projectId) => projectId !== P2,
        queue: {
          async enqueueInternal(input): Promise<EnqueueResult> {
            if (input.projectId === P1) {
              return {
                kind: "created",
                task: fakeTask(P1, { priority: "high", dedupeKey: "k-1" }),
                hits: [{ type: "github-token", count: 1 }],
              };
            }
            if (input.projectId === P3) {
              throw new Error("单工程数据库偶发超时 /secret/path");
            }
            return {
              kind: "existing",
              task: fakeTask(P4, { priority: "high", dedupeKey: "k-1" }),
            };
          },
        },
        log: {
          warn: () => undefined,
          error(info, message) {
            errors.push({ info, message });
          },
        },
      }),
    );

    const result = await service.dispatch(
      CALLER,
      { projectIds: [P1, P2, P3, P4], text: "升级脚手架", priority: "high", dedupeKey: "k-1" },
      "req-mix-1",
    );
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.response.priority).toBe("high");
    expect(result.response.dedupeKey).toBe("k-1");
    expect(result.response.summary).toEqual({
      requested: 4,
      created: 1,
      deduplicated: 1,
      blocked: 0,
      notFound: 1,
      failed: 1,
    });
    expect(result.response.results.map((r) => [r.projectId, r.outcome])).toEqual([
      [P1, "created"],
      [P2, "not_found"],
      [P3, "failed"],
      [P4, "deduplicated"],
    ]);
    expect(JSON.stringify(result.response)).not.toContain("/secret/path");
    expect(errors).toHaveLength(2);
    expect(errors[0]?.info).toMatchObject({ requestId: "req-mix-1", projectId: P3 });
    expect(errors[1]?.info).toMatchObject({
      requestId: "req-mix-1",
      eventType: BATCH_SUBMITTED,
    });
  });

  it("超出 tuning.maxProjects 返回 invalid 且零调用 canSeeProject/queue/eventLog", async () => {
    let touched = 0;
    const service = createBatchDispatchService(
      resolveBatchDispatchDeps({
        eventLog: {
          async emit(input) {
            touched += 1;
            return { id: 1, ...input, occurredAt: "" };
          },
        },
        canSeeProject: async () => {
          touched += 1;
          return true;
        },
        queue: {
          async enqueueInternal() {
            touched += 1;
            return { kind: "invalid", reason: "never" };
          },
        },
        tuning: { maxProjects: 2 },
      }),
    );

    const result = await service.dispatch(CALLER, { projectIds: [P1, P2, P3], text: "超限" });
    expect(result.kind).toBe("invalid");
    expect(touched).toBe(0);
  });

  it("canSeeProject 单工程抛错时同样隔离为 failed 且继续处理后续工程", async () => {
    const errors: Array<Record<string, unknown>> = [];
    const service = createBatchDispatchService(
      resolveBatchDispatchDeps({
        eventLog: {
          async emit(input) {
            return { id: 1, ...input, occurredAt: input.occurredAt ?? "" };
          },
        },
        canSeeProject: async (_caller, projectId) => {
          if (projectId === P1) throw new Error("可见性查询临时超时");
          return true;
        },
        queue: {
          async enqueueInternal(input) {
            return { kind: "created", task: fakeTask(input.projectId), hits: [] };
          },
        },
        log: {
          warn: () => undefined,
          error(info) {
            errors.push(info);
          },
        },
      }),
    );

    const result = await service.dispatch(
      CALLER,
      { projectIds: [P1, P2], text: "可见性容错" },
      "req-vis-err",
    );
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.response.summary).toEqual({
      requested: 2,
      created: 1,
      deduplicated: 0,
      blocked: 0,
      notFound: 0,
      failed: 1,
    });
    expect(result.response.results[0]).toMatchObject({
      projectId: P1,
      outcome: "failed",
      code: "internal_error",
    });
    expect(result.response.results[1]?.outcome).toBe("created");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ requestId: "req-vis-err", projectId: P1 });
  });
});
