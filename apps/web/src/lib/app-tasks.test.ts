import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import {
  appTaskTokensKey,
  buildAppTasksExample,
  buildUpdateTokenPatch,
  explainAppTasksFailure,
  formatTokenLimits,
  formatTokenPrefix,
  hasControlChar,
  hasTokenFormChanges,
  isDailyLimitReached,
  mapTokenFormIssues,
  parseTokenFormDraft,
  prependToken,
  replaceToken,
  tokenFormDraftOf,
  withoutToken,
  type AppTaskToken,
} from "./app-tasks.ts";

const makeToken = (overrides: Partial<AppTaskToken> = {}): AppTaskToken => ({
  id: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
  name: "工单机器人",
  tokenPrefix: "nx_task_abcdef",
  rateLimitPerMinute: 10,
  dailyLimit: 100,
  usedToday: 3,
  lastUsedAt: null,
  createdById: "33333333-3333-4333-8333-333333333333",
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
  ...overrides,
});

const apiFailure = (overrides: Partial<ApiFailure> = {}): ApiFailure => ({
  status: 400,
  code: "invalid_request",
  message: "请求不合法",
  requestId: "req-test-1",
  ...overrides,
});

describe("查询键与前缀格式化（AT-18）", () => {
  it("按 projectId 隔离查询键", () => {
    expect(appTaskTokensKey("proj-a")).toEqual(["app-tasks", "tokens", "proj-a"]);
    expect(appTaskTokensKey("proj-b")).toEqual(["app-tasks", "tokens", "proj-b"]);
  });

  it("展示前缀加省略号掩码", () => {
    expect(formatTokenPrefix("nx_task_abc123")).toBe("nx_task_abc123…");
  });
});

describe("限频摘要与触顶判断（设计 P4）", () => {
  it("双限频时展示「N 次/分 · 今日 M/K」", () => {
    expect(formatTokenLimits(makeToken())).toBe("10 次/分 · 今日 3/100");
  });

  it("仅分钟限频时日限显示不限", () => {
    expect(
      formatTokenLimits(makeToken({ rateLimitPerMinute: 20, dailyLimit: null, usedToday: 5 })),
    ).toBe("20 次/分 · 今日 5/不限");
  });

  it("仅日限频时分钟显示不限/分", () => {
    expect(
      formatTokenLimits(makeToken({ rateLimitPerMinute: null, dailyLimit: 50, usedToday: 0 })),
    ).toBe("不限/分 · 今日 0/50");
  });

  it("双不限时今日 0 次显示「不限」，有调用时附今日次数", () => {
    expect(
      formatTokenLimits(makeToken({ rateLimitPerMinute: null, dailyLimit: null, usedToday: 0 })),
    ).toBe("不限");
    expect(
      formatTokenLimits(makeToken({ rateLimitPerMinute: null, dailyLimit: null, usedToday: 4 })),
    ).toBe("不限 · 今日 4 次");
  });

  it("当日用量达到或超过日上限时标记已满，不限时始终为假", () => {
    expect(isDailyLimitReached(makeToken({ dailyLimit: 10, usedToday: 9 }))).toBe(false);
    expect(isDailyLimitReached(makeToken({ dailyLimit: 10, usedToday: 10 }))).toBe(true);
    expect(isDailyLimitReached(makeToken({ dailyLimit: null, usedToday: 999 }))).toBe(false);
  });
});

describe("app_tasks_* 错误码中文映射与 requestId 保留（AT-18）", () => {
  it("翻译 5 个模块专属错误码并携带服务端 requestId", () => {
    expect(
      explainAppTasksFailure(
        apiFailure({ status: 409, code: "app_tasks_token_name_taken", requestId: "req-409" }),
      ),
    ).toEqual({
      title: "令牌名称已被占用",
      detail: "同一工程下已存在同名令牌（不区分大小写），请换一个名称再试。",
      requestId: "req-409",
    });

    expect(
      explainAppTasksFailure(
        apiFailure({ status: 401, code: "app_tasks_token_invalid", requestId: "req-401" }),
      ).title,
    ).toBe("应用投递令牌无效");

    expect(
      explainAppTasksFailure(
        apiFailure({ status: 413, code: "app_tasks_payload_too_large", requestId: "req-413" }),
      ).title,
    ).toBe("请求体超过上限");

    expect(
      explainAppTasksFailure(
        apiFailure({ status: 422, code: "app_tasks_text_blocked", requestId: "req-422" }),
      ).title,
    ).toBe("任务说明被安检拦下");

    const rateLimited = explainAppTasksFailure(
      apiFailure({ status: 429, code: "app_tasks_rate_limited", requestId: "req-429" }),
      { retryAfterSeconds: 45 },
    );
    expect(rateLimited.title).toBe("触发投递限频");
    expect(rateLimited.detail).toContain("45 秒后");
    expect(rateLimited.requestId).toBe("req-429");
  });

  it("非专属码委托 explainFailure 且服务端错误保留 requestId，断网不带 unknown", () => {
    const server500 = explainAppTasksFailure(
      apiFailure({ status: 500, code: "internal_error", requestId: "req-500" }),
    );
    expect(server500.title).toBe("服务器出了问题");
    expect(server500.requestId).toBe("req-500");

    const notFound = explainAppTasksFailure(
      apiFailure({ status: 404, code: "not_found", requestId: "req-404" }),
    );
    expect(notFound.title).toBe("找不到");
    expect(notFound.requestId).toBe("req-404");

    const net = explainAppTasksFailure(
      apiFailure({ status: 0, code: "network_error", requestId: "unknown" }),
    );
    expect(net.title).toBe("连不上服务器");
    expect(net.requestId).toBeUndefined();
  });
});

describe("表单初值、纯函数校验与局部更新补丁", () => {
  it("新建预填默认 10 / 100；编辑回填原值且 null 转空串", () => {
    expect(tokenFormDraftOf()).toEqual({
      name: "",
      rateLimitPerMinute: "10",
      dailyLimit: "100",
    });
    expect(tokenFormDraftOf(makeToken({ rateLimitPerMinute: null, dailyLimit: 200 }))).toEqual({
      name: "工单机器人",
      rateLimitPerMinute: "",
      dailyLimit: "200",
    });
  });

  it("合法名称与留空（不限）通过校验", () => {
    const res = parseTokenFormDraft({
      name: "  巡检告警  ",
      rateLimitPerMinute: "",
      dailyLimit: "",
    });
    expect(res.errors).toEqual({});
    expect(res.parsed).toEqual({
      name: "巡检告警",
      rateLimitPerMinute: null,
      dailyLimit: null,
    });
  });

  it("按 Unicode 码点校验名称长度并拦截控制字符与空字符", () => {
    expect(hasControlChar("正常名称")).toBe(false);
    expect(hasControlChar("含空\u0000字符")).toBe(true);
    expect(hasControlChar("含换行\n")).toBe(true);

    expect(
      parseTokenFormDraft({ name: "   ", rateLimitPerMinute: "10", dailyLimit: "100" }).errors.name,
    ).toBe("请输入令牌名称");
    expect(
      parseTokenFormDraft({ name: "a\u0000b", rateLimitPerMinute: "10", dailyLimit: "100" }).errors
        .name,
    ).toContain("控制字符");
    // 64 个表情符 = 64 个码点（UTF-16 length 为 128），应通过；65 个应拦。
    expect(
      parseTokenFormDraft({ name: "🚀".repeat(64), rateLimitPerMinute: "10", dailyLimit: "100" })
        .errors,
    ).toEqual({});
    expect(
      parseTokenFormDraft({ name: "🚀".repeat(65), rateLimitPerMinute: "10", dailyLimit: "100" })
        .errors.name,
    ).toContain("64");
  });

  it("拦下越界、小数、负数与非数字限频输入", () => {
    for (const bad of ["0", "-1", "1001", "1.5", "1e2", "abc"]) {
      expect(
        parseTokenFormDraft({ name: "bot", rateLimitPerMinute: bad, dailyLimit: "100" }).errors
          .rateLimitPerMinute,
      ).toBeDefined();
    }
    for (const bad of ["0", "-5", "10001", "9.9", "+10"]) {
      expect(
        parseTokenFormDraft({ name: "bot", rateLimitPerMinute: "10", dailyLimit: bad }).errors
          .dailyLimit,
      ).toBeDefined();
    }
    expect(
      parseTokenFormDraft({ name: "bot", rateLimitPerMinute: "1000", dailyLimit: "10000" }).parsed,
    ).toEqual({ name: "bot", rateLimitPerMinute: 1000, dailyLimit: 10000 });
  });

  it("局部更新仅输出真正变化的键，无变化返回 undefined", () => {
    const current = makeToken({ name: "旧名", rateLimitPerMinute: 10, dailyLimit: 100 });
    expect(
      hasTokenFormChanges(current, { name: " 旧名 ", rateLimitPerMinute: "10", dailyLimit: "100" }),
    ).toBe(false);
    expect(
      buildUpdateTokenPatch(current, { name: "旧名", rateLimitPerMinute: 10, dailyLimit: 100 }),
    ).toBeUndefined();

    expect(
      hasTokenFormChanges(current, { name: "旧名", rateLimitPerMinute: "", dailyLimit: "100" }),
    ).toBe(true);
    expect(
      buildUpdateTokenPatch(current, { name: "新名", rateLimitPerMinute: null, dailyLimit: 100 }),
    ).toEqual({ name: "新名", rateLimitPerMinute: null });
  });

  it("将 400 issues 拆分到表单字段，其余落入 rest", () => {
    expect(
      mapTokenFormIssues(
        [
          { path: "name", message: "名称不对" },
          { path: "dailyLimit", message: "日限超界" },
          { path: "projectId", message: "未知工程" },
        ],
        "默认错误",
      ),
    ).toEqual({
      fields: { name: "名称不对", dailyLimit: "日限超界" },
      rest: ["未知工程"],
    });
    expect(mapTokenFormIssues(undefined, "默认错误")).toEqual({
      fields: {},
      rest: ["默认错误"],
    });
  });
});

describe("接入示例与清单缓存状态更新", () => {
  it("接入示例仅用当前源和占位符，绝不含服务器路径或 .jsonl（AT-04、AT-18）", () => {
    const example = buildAppTasksExample("https://nexus.example.com///");
    expect(example.url).toBe("https://nexus.example.com/api/v1/app-tasks");
    expect(example.endpointLine).toBe("POST https://nexus.example.com/api/v1/app-tasks");
    expect(example.authHeader).toBe("Authorization: Bearer <你的令牌>");
    expect(example.curlSnippet).toContain(example.url);
    expect(example.curlSnippet).toContain("Authorization: Bearer <你的令牌>");
    expect(JSON.parse(example.jsonBody)).toMatchObject({
      priority: "low",
    });
    expect(example.curlSnippet).not.toContain(".jsonl");
    expect(example.curlSnippet).not.toMatch(/\/Users\/|C:\\|DATA_DIR/);
  });

  it("清单缓存辅助：签发前置、编辑/轮换原地替换、吊销移除", () => {
    const a = makeToken({ id: "a", name: "甲" });
    const b = makeToken({ id: "b", name: "乙" });
    expect(prependToken([a], b)).toEqual([b, a]);
    expect(prependToken([a, b], { ...b, name: "乙新" })).toEqual([{ ...b, name: "乙新" }, a]);

    expect(replaceToken([a, b], { ...b, name: "乙改" })).toEqual([a, { ...b, name: "乙改" }]);
    expect(replaceToken([a], b)).toEqual([b, a]);

    expect(withoutToken([a, b], "a")).toEqual([b]);
    expect(withoutToken([a, b], "missing")).toEqual([a, b]);
  });
});
