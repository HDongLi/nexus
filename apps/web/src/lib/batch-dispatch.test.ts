import { describe, expect, it } from "vitest";
import {
  BATCH_MAX_PROJECTS,
  DEFAULT_BATCH_PRIORITY,
  batchDispatchFormError,
  batchItemRedactedCount,
  batchOutcomeInfo,
  batchSummaryLine,
  batchSummaryTitle,
  batchSummaryTone,
  buildBatchDispatchBody,
  codepointLength,
  dispatchActionLabels,
  explainBatchDispatchFailure,
  filterBatchProjects,
  initialSelectedProjectIds,
  needsConfirmDispatch,
  projectLabelOf,
  queueRefreshProjectIds,
  selectVisibleProjects,
  toggleProjectSelection,
  type BatchDispatchItem,
  type BatchDispatchOutcome,
  type BatchDispatchSummary,
} from "./batch-dispatch.ts";
import { NETWORK_FAILURE } from "./failure.ts";
import type { Project } from "./projects.ts";
import { DEDUPE_KEY_MAX_CODEPOINTS, TASK_TEXT_MAX_CODEPOINTS } from "./queue.ts";

const makeProject = (index: number, overrides: Partial<Project> = {}): Project => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  slug: `proj-${String(index)}`,
  displayName: `工程 ${String(index)}`,
  avatar: "",
  createdById: "11111111-1111-4000-8000-000000000001",
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
  ...overrides,
});

const makeTask = (projectId: string) => ({
  id: "22222222-2222-4000-8000-000000000001",
  projectId,
  status: "queued" as const,
  priority: "low" as const,
  source: "batch-dispatch",
  dedupeKey: "",
  createdAt: "2026-12-07T00:00:00.000Z",
});

describe("批量派单默认选中、搜索与多选上限（BD-12）", () => {
  const projects = Array.from({ length: 25 }, (_, index) => makeProject(index + 1));

  it("缺省优先级固定为 low，上限为 20", () => {
    expect(DEFAULT_BATCH_PRIORITY).toBe("low");
    expect(BATCH_MAX_PROJECTS).toBe(20);
  });

  it("打开时仅当 defaultProjectId 位于可见工程清单中才预选", () => {
    const first = projects[0]!;
    expect(initialSelectedProjectIds(projects, first.id)).toEqual([first.id]);
    expect(initialSelectedProjectIds(projects, null)).toEqual([]);
    expect(initialSelectedProjectIds(projects, "99999999-9999-4000-8000-999999999999")).toEqual([]);
  });

  it("按显示名与短名大小写不敏感过滤且保持原序", () => {
    const custom = [
      makeProject(1, { slug: "alpha-web", displayName: "前端门户" }),
      makeProject(2, { slug: "beta-api", displayName: "Alpha 网关" }),
      makeProject(3, { slug: "gamma-cli", displayName: "" }),
    ];
    expect(filterBatchProjects(custom, "  ALPHA ").map((item) => item.slug)).toEqual([
      "alpha-web",
      "beta-api",
    ]);
    expect(filterBatchProjects(custom, "gamma").map((item) => item.slug)).toEqual(["gamma-cli"]);
    expect(filterBatchProjects(custom, "")).toHaveLength(3);
  });

  it("切换勾选：达上限时拦截新增，仍允许移出已选工程", () => {
    const twentyIds = projects.slice(0, BATCH_MAX_PROJECTS).map((item) => item.id);
    const extraId = projects[20]!.id;
    expect(toggleProjectSelection(twentyIds, extraId)).toEqual(twentyIds);
    const removed = toggleProjectSelection(twentyIds, twentyIds[0]!);
    expect(removed).toHaveLength(BATCH_MAX_PROJECTS - 1);
    expect(toggleProjectSelection(removed, extraId)).toContain(extraId);
  });

  it("选中前 20 个可见：保留已选并补选至上限且去重", () => {
    const picked = selectVisibleProjects([], projects);
    expect(picked).toHaveLength(BATCH_MAX_PROJECTS);
    expect(picked[0]).toBe(projects[0]!.id);
    expect(picked[19]).toBe(projects[19]!.id);

    const existing = [projects[24]!.id, projects[0]!.id];
    const merged = selectVisibleProjects(existing, projects.slice(0, 22));
    expect(merged).toHaveLength(BATCH_MAX_PROJECTS);
    expect(new Set(merged).size).toBe(BATCH_MAX_PROJECTS);
    expect(merged.slice(0, 2)).toEqual(existing);
  });
});

describe("表单校验与请求体组装（BD-02、BD-12）", () => {
  const idA = makeProject(1).id;
  const idB = makeProject(2).id;

  const cases: readonly {
    name: string;
    input: { projectIds: string[]; text: string; dedupeKey: string };
    expectedField: "projectIds" | "text" | "dedupeKey" | null;
  }[] = [
    {
      name: "空工程清单",
      input: { projectIds: [], text: "同步依赖", dedupeKey: "" },
      expectedField: "projectIds",
    },
    {
      name: "超过 20 个工程",
      input: {
        projectIds: Array.from({ length: 21 }, (_, index) => makeProject(index + 1).id),
        text: "同步依赖",
        dedupeKey: "",
      },
      expectedField: "projectIds",
    },
    {
      name: "大小写重复工程编号",
      input: { projectIds: [idA, idA.toUpperCase()], text: "同步依赖", dedupeKey: "" },
      expectedField: "projectIds",
    },
    {
      name: "纯空白任务说明",
      input: { projectIds: [idA], text: "  \n\t ", dedupeKey: "" },
      expectedField: "text",
    },
    {
      name: "任务说明含 NUL 字符",
      input: { projectIds: [idA], text: "检查\u0000配置", dedupeKey: "" },
      expectedField: "text",
    },
    {
      name: "任务说明恰为 20000 个四字节码点放行",
      input: {
        projectIds: [idA],
        text: "🛰".repeat(TASK_TEXT_MAX_CODEPOINTS),
        dedupeKey: "",
      },
      expectedField: null,
    },
    {
      name: "任务说明超出 20000 码点拦下",
      input: {
        projectIds: [idA],
        text: "研".repeat(TASK_TEXT_MAX_CODEPOINTS + 1),
        dedupeKey: "",
      },
      expectedField: "text",
    },
    {
      name: "判重键含 NUL 字符拦下",
      input: { projectIds: [idA], text: "同步依赖", dedupeKey: "k\u00001" },
      expectedField: "dedupeKey",
    },
    {
      name: "判重键恰为 128 码点放行",
      input: {
        projectIds: [idA, idB],
        text: "同步依赖",
        dedupeKey: "键".repeat(DEDUPE_KEY_MAX_CODEPOINTS),
      },
      expectedField: null,
    },
    {
      name: "判重键超出 128 码点拦下",
      input: {
        projectIds: [idA],
        text: "同步依赖",
        dedupeKey: "k".repeat(DEDUPE_KEY_MAX_CODEPOINTS + 1),
      },
      expectedField: "dedupeKey",
    },
  ];

  for (const tc of cases) {
    it(tc.name, () => {
      const error = batchDispatchFormError(tc.input);
      expect(error?.field ?? null).toBe(tc.expectedField);
    });
  }

  it("码点计数与请求体修剪、可选 dedupeKey 省略", () => {
    expect(codepointLength("🛰A")).toBe(2);
    const withDedupe = buildBatchDispatchBody({
      projectIds: [idA, idB],
      text: "  统一升级依赖 \n",
      priority: "high",
      dedupeKey: "  chore-01  ",
    });
    expect(withDedupe).toEqual({
      projectIds: [idA, idB],
      text: "统一升级依赖",
      priority: "high",
      dedupeKey: "chore-01",
    });
    const withoutDedupe = buildBatchDispatchBody({
      projectIds: [idA],
      text: "  巡检  ",
      priority: "low",
      dedupeKey: "   ",
    });
    expect(withoutDedupe).toEqual({
      projectIds: [idA],
      text: "巡检",
      priority: "low",
    });
    expect("dedupeKey" in withoutDedupe).toBe(false);
  });
});

describe("两步确认阈值、错误映射与逐项回报辅助（BD-13）", () => {
  it("仅 ≥2 个工程需要两步确认，文案随数量变化", () => {
    expect(needsConfirmDispatch(0)).toBe(false);
    expect(needsConfirmDispatch(1)).toBe(false);
    expect(needsConfirmDispatch(2)).toBe(true);
    expect(dispatchActionLabels(1).idle).toBe("派发到 1 个工程");
    expect(dispatchActionLabels(3)).toMatchObject({
      idle: "派发到 3 个工程",
      confirm: "确认派发到 3 个工程",
    });
  });

  it("422 batch_dispatch_text_blocked 映射保留 requestId；网络失败不带 unknown", () => {
    const blocked = explainBatchDispatchFailure(
      {
        status: 422,
        code: "batch_dispatch_text_blocked",
        message: "安检拦下了这段任务说明",
        requestId: "req-bd-422",
      },
      { hits: [{ type: "github-token", count: 1 }] },
    );
    expect(blocked).toEqual({
      title: "批量派单被安检拦下了",
      detail: "内容里有像凭据的东西，本次未向任何工程入队，哪里都没有留下。改写后再试。",
      requestId: "req-bd-422",
    });

    const invalid = explainBatchDispatchFailure({
      status: 400,
      code: "invalid_request",
      message: "参数不合法",
      requestId: "req-bd-400",
    });
    expect(invalid.title).toBe("提交的内容不合法");
    expect(invalid.requestId).toBe("req-bd-400");

    const offline = explainBatchDispatchFailure(NETWORK_FAILURE);
    expect(offline.title).toBe("连不上服务器");
    expect(offline.requestId).toBeUndefined();
  });

  it("摘要语气仅全新建为 success，含判重/拦截/无权/失败均为 info", () => {
    const allCreated: BatchDispatchSummary = {
      requested: 2,
      created: 2,
      deduplicated: 0,
      blocked: 0,
      notFound: 0,
      failed: 0,
    };
    const withDedupe: BatchDispatchSummary = {
      requested: 2,
      created: 1,
      deduplicated: 1,
      blocked: 0,
      notFound: 0,
      failed: 0,
    };
    const allDedupe: BatchDispatchSummary = {
      requested: 2,
      created: 0,
      deduplicated: 2,
      blocked: 0,
      notFound: 0,
      failed: 0,
    };
    const allFailed: BatchDispatchSummary = {
      requested: 2,
      created: 0,
      deduplicated: 0,
      blocked: 1,
      notFound: 1,
      failed: 0,
    };

    expect(batchSummaryTone(allCreated)).toBe("success");
    expect(batchSummaryTitle(allCreated)).toBe("已向 2 个工程派发任务");
    expect(batchSummaryTone(withDedupe)).toBe("info");
    expect(batchSummaryTitle(withDedupe)).toBe("批量派单已完成（共 2 个工程）");
    expect(batchSummaryTone(allDedupe)).toBe("info");
    expect(batchSummaryTitle(allDedupe)).toBe("全部 2 个工程已判重，未新建任务");
    expect(batchSummaryTone(allFailed)).toBe("info");
    expect(batchSummaryTitle(allFailed)).toBe("本次未成功入队任何任务");
    expect(batchSummaryLine(withDedupe)).toBe(
      "已入队 1 · 已判重 1 · 安检拦截 0 · 无权/不存在 0 · 失败 0",
    );
  });

  it("五种 outcome 状态徽章映射精确对齐 BD-13", () => {
    const expected: Record<BatchDispatchOutcome, { tone: string; label: string }> = {
      created: { tone: "ok", label: "已入队" },
      deduplicated: { tone: "neutral", label: "已判重" },
      blocked: { tone: "fail", label: "安检拦截" },
      not_found: { tone: "fail", label: "无权或不存在" },
      failed: { tone: "fail", label: "入队失败" },
    };
    for (const [outcome, spec] of Object.entries(expected)) {
      expect(batchOutcomeInfo(outcome as BatchDispatchOutcome)).toEqual(spec);
    }
  });

  it("脱敏计数、队列缓存刷新集合与未知工程回退名", () => {
    const p1 = makeProject(1);
    const p2 = makeProject(2);
    const p3 = makeProject(3);
    const p4 = makeProject(4);
    const results: BatchDispatchItem[] = [
      {
        projectId: p1.id,
        outcome: "created",
        task: makeTask(p1.id),
        inspection: {
          hits: [
            { type: "github-token", count: 1 },
            { type: "jwt", count: 2 },
          ],
        },
      },
      { projectId: p2.id, outcome: "deduplicated", task: makeTask(p2.id) },
      { projectId: p3.id, outcome: "not_found", code: "not_found", message: "没有这个工程" },
      { projectId: p4.id, outcome: "failed", code: "internal_error", message: "失败" },
    ];
    expect(batchItemRedactedCount(results[0]!)).toBe(3);
    expect(batchItemRedactedCount(results[1]!)).toBeNull();
    expect(queueRefreshProjectIds(results)).toEqual([p1.id, p2.id]);

    const map = new Map<string, Project>([[p1.id, p1]]);
    expect(projectLabelOf(p1.id, map)).toEqual({
      name: p1.displayName,
      slug: p1.slug,
      letter: "工",
    });
    expect(projectLabelOf(p3.id, map)).toEqual({
      name: p3.id,
      slug: null,
      letter: "?",
    });
  });
});
