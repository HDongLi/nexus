import type { TaskRow } from "@nexus/queue";
import { describe, expect, it } from "vitest";
import { BATCH_DISPATCH_SOURCE, BATCH_MAX_PROJECTS } from "./schemas.ts";
import {
  DEFAULT_TUNING,
  mergeBlockedHits,
  resolveBatchDispatchDeps,
  summarizeResults,
  toBatchTaskSummary,
} from "./shared.ts";

const P1 = "10000000-0000-4000-8000-000000000001";
const P2 = "10000000-0000-4000-8000-000000000002";
const P3 = "10000000-0000-4000-8000-000000000003";
const P4 = "10000000-0000-4000-8000-000000000004";
const P5 = "10000000-0000-4000-8000-000000000005";

function makeTaskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "20000000-0000-4000-8000-000000000001",
    projectId: P1,
    text: "绝不应被回执回显的长正文",
    priority: "low",
    pinnedAt: null,
    status: "queued",
    reason: "内部状态说明",
    createdById: "40000000-0000-4000-8000-000000000001",
    source: BATCH_DISPATCH_SOURCE,
    dedupeKey: null,
    attempt: 1,
    sandboxId: "sb-secret",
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

describe("toBatchTaskSummary（BD-04）", () => {
  it("严格仅投影 7 个键，null dedupeKey 归一为空串，不泄露 text/sandboxId/reason/createdById", () => {
    const summary = toBatchTaskSummary(makeTaskRow());
    expect(Object.keys(summary).sort()).toEqual([
      "createdAt",
      "dedupeKey",
      "id",
      "priority",
      "projectId",
      "source",
      "status",
    ]);
    expect(summary).toEqual({
      id: "20000000-0000-4000-8000-000000000001",
      projectId: P1,
      status: "queued",
      priority: "low",
      source: BATCH_DISPATCH_SOURCE,
      dedupeKey: "",
      createdAt: "2026-12-07T08:00:00.000Z",
    });

    const withKey = toBatchTaskSummary(makeTaskRow({ dedupeKey: "chore-01", priority: "high" }));
    expect(withKey.dedupeKey).toBe("chore-01");
    expect(withKey.priority).toBe("high");
  });
});

describe("summarizeResults（BD-05..BD-07）", () => {
  it("五类结果计数精确且恒满足各项之和等于 requested", () => {
    const task = toBatchTaskSummary(makeTaskRow());
    const summary = summarizeResults([
      { projectId: P1, outcome: "created", task },
      { projectId: P2, outcome: "deduplicated", task: { ...task, projectId: P2 } },
      { projectId: P3, outcome: "not_found", code: "not_found", message: "没有这个工程" },
      {
        projectId: P4,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        message: "安检拦下",
        hits: [{ type: "secret", count: 1 }],
      },
      { projectId: P5, outcome: "failed", code: "internal_error", message: "失败" },
    ]);
    expect(summary).toEqual({
      requested: 5,
      created: 1,
      deduplicated: 1,
      blocked: 1,
      notFound: 1,
      failed: 1,
    });
    expect(
      summary.created + summary.deduplicated + summary.blocked + summary.notFound + summary.failed,
    ).toBe(summary.requested);
  });
});

describe("mergeBlockedHits（BD-08）", () => {
  it("同文本在多工程被拦截时不把命中次数按工程数倍增，同时保留不同工程命中的规则类型", () => {
    const merged = mergeBlockedHits([
      {
        projectId: P1,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        message: "拦下",
        hits: [
          { type: "credential_exfil", count: 1 },
          { type: "private_key", count: 1 },
        ],
      },
      {
        projectId: P2,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        message: "拦下",
        hits: [
          { type: "credential_exfil", count: 1 },
          { type: "custom_policy", count: 2 },
        ],
      },
      {
        projectId: P3,
        outcome: "created",
        task: toBatchTaskSummary(makeTaskRow({ projectId: P3 })),
        inspection: { hits: [{ type: "redacted_only", count: 3 }] },
      },
    ]);
    expect(merged).toEqual([
      { type: "credential_exfil", count: 1 },
      { type: "private_key", count: 1 },
      { type: "custom_policy", count: 2 },
    ]);
  });

  it("单个被拦截项内出现同名命中时先聚合再跨工程取最大值", () => {
    const merged = mergeBlockedHits([
      {
        projectId: P1,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        message: "拦下",
        hits: [
          { type: "token", count: 1 },
          { type: "token", count: 2 },
        ],
      },
      {
        projectId: P2,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        message: "拦下",
        hits: [{ type: "token", count: 1 }],
      },
    ]);
    expect(merged).toEqual([{ type: "token", count: 3 }]);
  });
});

describe("resolveBatchDispatchDeps 调参边界", () => {
  const base = {
    eventLog: {
      emit: async () => ({ id: 1, type: "t", source: "s", payload: {}, occurredAt: "" }),
    },
    canSeeProject: async () => true,
    queue: { enqueueInternal: async () => ({ kind: "invalid" as const, reason: "stub" }) },
  };

  it("允许收窄 maxProjects，拒绝非法值与超上限放宽", () => {
    expect(resolveBatchDispatchDeps(base).tuning).toEqual(DEFAULT_TUNING);
    expect(
      resolveBatchDispatchDeps({ ...base, tuning: { maxProjects: 3 } }).tuning.maxProjects,
    ).toBe(3);
    expect(
      resolveBatchDispatchDeps({ ...base, tuning: { maxProjects: 0 } }).tuning.maxProjects,
    ).toBe(BATCH_MAX_PROJECTS);
    expect(
      resolveBatchDispatchDeps({ ...base, tuning: { maxProjects: 99 } }).tuning.maxProjects,
    ).toBe(BATCH_MAX_PROJECTS);
  });
});
