import { DEDUPE_MAX_CODEPOINTS, TASK_TEXT_MAX_CODEPOINTS } from "@nexus/queue";
import { describe, expect, it } from "vitest";
import {
  BATCH_DISPATCH_SOURCE,
  BATCH_MAX_PROJECTS,
  batchDispatchItemSchema,
  batchDispatchRequest,
  batchDispatchResponse,
  batchDispatchSummarySchema,
  batchTaskSummarySchema,
} from "./schemas.ts";

const P1 = "10000000-0000-4000-8000-000000000001";
const P2 = "10000000-0000-4000-8000-000000000002";
const T1 = "20000000-0000-4000-8000-000000000001";
const B1 = "30000000-0000-4000-8000-000000000001";

function uuidAt(index: number): string {
  return `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

describe("batchDispatchRequest 严格校验（BD-02）", () => {
  it("合法请求通过：最小字段、完整字段、20 工程边界与多字节码点上限", () => {
    expect(batchDispatchRequest.safeParse({ projectIds: [P1], text: "同步依赖版本" }).success).toBe(
      true,
    );
    expect(
      batchDispatchRequest.safeParse({
        projectIds: Array.from({ length: BATCH_MAX_PROJECTS }, (_, i) => uuidAt(i + 1)),
        text: "🚀".repeat(TASK_TEXT_MAX_CODEPOINTS),
        priority: "high",
        dedupeKey: "键".repeat(DEDUPE_MAX_CODEPOINTS),
      }).success,
    ).toBe(true);
  });

  const invalidCases: Array<[string, unknown]> = [
    ["缺 projectIds", { text: "ok" }],
    ["缺 text", { projectIds: [P1] }],
    ["空 projectIds", { projectIds: [], text: "ok" }],
    [
      "超过 20 个工程",
      {
        projectIds: Array.from({ length: BATCH_MAX_PROJECTS + 1 }, (_, i) => uuidAt(i + 1)),
        text: "ok",
      },
    ],
    ["非 UUID 工程编号", { projectIds: ["not-a-uuid"], text: "ok" }],
    ["重复工程 UUID", { projectIds: [P1, P1], text: "ok" }],
    [
      "大小写不同的重复 UUID",
      {
        projectIds: [
          "10000000-0000-4000-8000-00000000000a",
          "10000000-0000-4000-8000-00000000000A",
        ],
        text: "ok",
      },
    ],
    ["空正文", { projectIds: [P1], text: "" }],
    ["纯空白正文", { projectIds: [P1], text: "  \n\t  " }],
    ["正文含 U+0000", { projectIds: [P1], text: "前\u0000后" }],
    ["正文超 20,000 码点", { projectIds: [P1], text: "字".repeat(TASK_TEXT_MAX_CODEPOINTS + 1) }],
    ["非法 priority", { projectIds: [P1], text: "ok", priority: "urgent" }],
    ["空 dedupeKey", { projectIds: [P1], text: "ok", dedupeKey: "" }],
    ["dedupeKey 含 U+0000", { projectIds: [P1], text: "ok", dedupeKey: "k\u00001" }],
    [
      "dedupeKey 超 128 码点",
      { projectIds: [P1], text: "ok", dedupeKey: "k".repeat(DEDUPE_MAX_CODEPOINTS + 1) },
    ],
    ["未知键 source", { projectIds: [P1], text: "ok", source: "api" }],
    ["未知键 createdById", { projectIds: [P1], text: "ok", createdById: P2 }],
    ["未知键 status", { projectIds: [P1], text: "ok", status: "queued" }],
    ["未知键 mode", { projectIds: [P1], text: "ok", mode: "tmux" }],
    ["未知键 broadcastAll", { projectIds: [P1], text: "ok", broadcastAll: true }],
    ["未知键 session", { projectIds: [P1], text: "ok", session: "main" }],
  ];

  it.each(invalidCases)("拒绝非法体：%s", (_label, payload) => {
    expect(batchDispatchRequest.safeParse(payload).success).toBe(false);
  });
});

describe("响应与回执严格对象形状（BD-04）", () => {
  const summaryTask = {
    id: T1,
    projectId: P1,
    status: "queued" as const,
    priority: "low" as const,
    source: BATCH_DISPATCH_SOURCE,
    dedupeKey: "batch-key-1",
    createdAt: "2026-12-07T00:00:00.000Z",
  };

  it("BatchTaskSummary 严格 7 键，拒绝 text 等额外字段", () => {
    expect(batchTaskSummarySchema.safeParse(summaryTask).success).toBe(true);
    expect(batchTaskSummarySchema.safeParse({ ...summaryTask, text: "不应出现" }).success).toBe(
      false,
    );
  });

  it("BatchDispatchItem 覆盖 5 种判别分支且拒绝多余键", () => {
    const items = [
      {
        projectId: P1,
        outcome: "created",
        task: summaryTask,
        inspection: { hits: [{ type: "github-token", count: 1 }] },
      },
      { projectId: P1, outcome: "deduplicated", task: summaryTask },
      { projectId: P2, outcome: "not_found", code: "not_found", message: "没有这个工程" },
      {
        projectId: P2,
        outcome: "blocked",
        code: "batch_dispatch_text_blocked",
        message: "安检拦下",
        hits: [{ type: "credential_exfil", count: 1 }],
      },
      { projectId: P2, outcome: "failed", code: "internal_error", message: "入队失败" },
    ];
    for (const item of items) {
      expect(batchDispatchItemSchema.safeParse(item).success).toBe(true);
      expect(batchDispatchItemSchema.safeParse({ ...item, extra: 1 }).success).toBe(false);
    }
  });

  it("BatchDispatchSummary 严格 6 键、BatchDispatchResponse 严格 5 键", () => {
    const summary = {
      requested: 2,
      created: 1,
      deduplicated: 0,
      blocked: 0,
      notFound: 1,
      failed: 0,
    };
    expect(batchDispatchSummarySchema.safeParse(summary).success).toBe(true);
    expect(batchDispatchSummarySchema.safeParse({ ...summary, extra: 0 }).success).toBe(false);

    const response = {
      batchId: B1,
      priority: "low",
      dedupeKey: "",
      summary,
      results: [
        { projectId: P1, outcome: "created", task: summaryTask },
        { projectId: P2, outcome: "not_found", code: "not_found", message: "没有这个工程" },
      ],
    };
    expect(batchDispatchResponse.safeParse(response).success).toBe(true);
    expect(batchDispatchResponse.safeParse({ ...response, text: "不应回显" }).success).toBe(false);
  });
});
