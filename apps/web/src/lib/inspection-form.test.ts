import { describe, expect, it } from "vitest";
import type { ApiFailure } from "@nexus/api-client";
import {
  CLOSE_GATE_TITLE,
  FIELD_RULES,
  configFailureView,
  fieldIssuesOf,
  formDiffers,
  inspectionFormOf,
  modelPatchOf,
  withFieldNotes,
  withoutFieldError,
  type InspectionForm,
  type InspectionModelConfig,
} from "./inspection.ts";

// 配置那一块的纯函数（设计 12「配置那一块」「失败常显」）：小表单只发和现状不同的键、400 按字段路径翻成人话、
// 改配置失败之后显示什么。从 inspection.test.ts 拆出来是为了那个文件的 400 行上限（铁律 8，2026-12-03 T-0096）。

const config = (patch: Partial<InspectionModelConfig> = {}): InspectionModelConfig => ({
  enabled: false,
  url: "",
  timeoutMs: 6000,
  threshold: 0.85,
  ...patch,
});

const failure = (patch: Partial<ApiFailure> = {}): ApiFailure => ({
  status: 400,
  code: "invalid_request",
  message: "请求参数不合法",
  requestId: "req-1",
  ...patch,
});

describe("地址、超时、阈值的小表单：只发和现状不同的键（IN-33）", () => {
  const current = config({ url: "http://127.0.0.1:4265" });

  it("从现状填表单", () => {
    expect(inspectionFormOf(current)).toEqual({
      url: "http://127.0.0.1:4265",
      timeoutMs: "6000",
      threshold: "0.85",
    });
  });

  it.each([
    [
      "什么都没改",
      { url: "http://127.0.0.1:4265", timeoutMs: "6000", threshold: "0.85" },
      undefined,
      {},
    ],
    [
      "只改了地址",
      { url: "http://127.0.0.1:4270", timeoutMs: "6000", threshold: "0.85" },
      { url: "http://127.0.0.1:4270" },
      {},
    ],
    [
      "地址清空是「没配」，也发",
      { url: "", timeoutMs: "6000", threshold: "0.85" },
      { url: "" },
      {},
    ],
    [
      "地址首尾的空白不算",
      { url: "  http://127.0.0.1:4265/  ", timeoutMs: "6000", threshold: "0.85" },
      { url: "http://127.0.0.1:4265/" },
      {},
    ],
    [
      "只改了超时",
      { url: "http://127.0.0.1:4265", timeoutMs: "8000", threshold: "0.85" },
      { timeoutMs: 8000 },
      {},
    ],
    [
      "只改了阈值",
      { url: "http://127.0.0.1:4265", timeoutMs: "6000", threshold: "0.9" },
      { threshold: 0.9 },
      {},
    ],
    [
      "三样都改",
      { url: "", timeoutMs: "30000", threshold: "0.5" },
      { url: "", timeoutMs: 30000, threshold: 0.5 },
      {},
    ],
    [
      "写法不同、数值一样：不发",
      { url: "http://127.0.0.1:4265", timeoutMs: "6000.0", threshold: "0.850" },
      undefined,
      {},
    ],
    [
      "超时不是整数",
      { url: "http://127.0.0.1:4265", timeoutMs: "100.5", threshold: "0.85" },
      undefined,
      { timeoutMs: "超时要填一个整数（毫秒）" },
    ],
    [
      "超时不是数",
      { url: "http://127.0.0.1:4265", timeoutMs: "abc", threshold: "0.85" },
      undefined,
      { timeoutMs: "超时要填一个整数（毫秒）" },
    ],
    [
      "超时清空了",
      { url: "http://127.0.0.1:4265", timeoutMs: "", threshold: "0.85" },
      undefined,
      { timeoutMs: "超时要填一个整数（毫秒）" },
    ],
    [
      "阈值不是数",
      { url: "http://127.0.0.1:4265", timeoutMs: "6000", threshold: "高" },
      undefined,
      { threshold: "阈值要填一个数" },
    ],
    [
      "阈值清空了",
      { url: "http://127.0.0.1:4265", timeoutMs: "6000", threshold: " " },
      undefined,
      { threshold: "阈值要填一个数" },
    ],
    [
      "一样填错了、一样填对了：对的那照样发，错的那句挨着说",
      { url: "http://127.0.0.1:4270", timeoutMs: "abc", threshold: "0.85" },
      { url: "http://127.0.0.1:4270" },
      { timeoutMs: "超时要填一个整数（毫秒）" },
    ],
  ] as const)("：%s", (_name, form, patch, errors) => {
    expect(modelPatchOf(current, form as InspectionForm)).toEqual({ patch, errors });
  });

  it("页面上的「有没有要保存的」按写法比：改回去就不算", () => {
    expect(formDiffers(current, inspectionFormOf(current))).toBe(false);
    expect(formDiffers(current, { ...inspectionFormOf(current), threshold: "0.9" })).toBe(true);
  });
});

describe("400 按字段路径把人话挨到字段旁（IN-02、IN-33）", () => {
  it("三个字段的句子", () => {
    expect(FIELD_RULES.url).toBe("地址要是 http 或 https 开头的完整地址，不带账号口令、查询串和 #");
    expect(FIELD_RULES.timeoutMs).toBe("超时要在 100 到 30000 毫秒之间");
    expect(FIELD_RULES.threshold).toBe("阈值要大于 0、小于 1");
  });

  it("认得的路径挨到字段旁，认不出的照服务器那句转述", () => {
    expect(
      fieldIssuesOf(
        [
          { path: "model.url", message: "地址要是 http…" },
          { path: "model.threshold", message: "阈值要…" },
          { path: "", message: "Unrecognized key: mode" },
          { path: "model", message: "model 里至少带一个键" },
        ],
        "请求参数不合法",
      ),
    ).toEqual({
      fields: { url: FIELD_RULES.url, threshold: FIELD_RULES.threshold },
      rest: ["Unrecognized key: mode", "model 里至少带一个键"],
    });
  });

  it("服务器没逐条给话：整句转述", () => {
    expect(fieldIssuesOf(undefined, "请求参数不合法")).toEqual({
      fields: {},
      rest: ["请求参数不合法"],
    });
    expect(fieldIssuesOf([], "请求参数不合法")).toEqual({ fields: {}, rest: ["请求参数不合法"] });
  });

  it("关闸的后果那一句", () => {
    expect(CLOSE_GATE_TITLE).toBe("关了之后，发给代理的消息不再脱敏");
  });
});

describe("框下面那句红字：页面说的和服务器说的记在同一张表，值一变就清那一条（审查 T-0104 D-03）", () => {
  const TIMEOUT_PAGE_NOTE = "超时要填一个整数（毫秒）";

  it("服务器 400 的几句并进页面那张表；同一个框两句都有，以服务器说的为准", () => {
    expect(withFieldNotes({}, { url: FIELD_RULES.url })).toEqual({ url: FIELD_RULES.url });
    expect(
      withFieldNotes(
        { url: TIMEOUT_PAGE_NOTE },
        { url: FIELD_RULES.url, threshold: FIELD_RULES.threshold },
      ),
    ).toEqual({ url: FIELD_RULES.url, threshold: FIELD_RULES.threshold });
  });

  it("页面拦下几句时只顶掉它们各自的框：没被说到的框，服务器那句留着（那句话仍然成立）", () => {
    expect(
      withFieldNotes(
        { url: FIELD_RULES.url, timeoutMs: FIELD_RULES.timeoutMs },
        { timeoutMs: TIMEOUT_PAGE_NOTE },
      ),
    ).toEqual({ url: FIELD_RULES.url, timeoutMs: TIMEOUT_PAGE_NOTE });
  });

  it("人改了哪个框，那个框那句就撤；别的框那句不动", () => {
    const notes = {
      url: FIELD_RULES.url,
      timeoutMs: FIELD_RULES.timeoutMs,
      threshold: FIELD_RULES.threshold,
    };
    expect(withoutFieldError(notes, "url")).toEqual({
      timeoutMs: FIELD_RULES.timeoutMs,
      threshold: FIELD_RULES.threshold,
    });
    expect(withoutFieldError(withoutFieldError(notes, "url"), "timeoutMs")).toEqual({
      threshold: FIELD_RULES.threshold,
    });
  });

  it("改回现状也算改过：撤那句只认框，不看新值（地址空着是「没配」，也要撤得掉）", () => {
    // 函数签名里没有新值：调用方一改就撤，清空也是改。
    expect(withoutFieldError({ url: FIELD_RULES.url }, "url")).toEqual({});
  });

  it("那句本来就不在：原样交回同一个对象（状态不变，React 不多画一遍）", () => {
    const notes = { url: FIELD_RULES.url };
    expect(withoutFieldError(notes, "threshold")).toBe(notes);
    expect(withoutFieldError(notes, "url")).not.toBe(notes);
  });
});

describe("改配置失败之后显示什么", () => {
  it("400：字段旁的句子和认不出路径的几句分开交；预期内的失败不带请求号", () => {
    const view = configFailureView(failure(), {
      issues: [
        { path: "model.url", message: "x" },
        { path: "", message: "Unrecognized key: mode" },
      ],
    });
    expect(view).toEqual({
      title: "提交的内容不合法",
      detail: "Unrecognized key: mode",
      fields: { url: FIELD_RULES.url },
    });
  });

  it("别的失败照 explainFailure 翻好的说，带请求号", () => {
    const view = configFailureView(
      failure({ status: 500, code: "internal_error", message: "服务器内部错误" }),
      {},
    );
    expect(view).toEqual({
      title: "服务器出了问题",
      detail: "带上下面的请求号找管理员。",
      requestId: "req-1",
      fields: {},
    });
  });

  it("预期内的失败没有请求号就不带这个键", () => {
    const view = configFailureView(failure({ status: 403, code: "auth_forbidden" }), {});
    expect(view).not.toHaveProperty("requestId");
  });

  it("400 的几条全挨到字段旁：块里那一条没有话（detail 是空的），组件据此不画它", () => {
    const view = configFailureView(failure(), {
      issues: [
        { path: "model.url", message: "x" },
        { path: "model.timeoutMs", message: "y" },
      ],
    });
    expect(view).toEqual({
      title: "提交的内容不合法",
      detail: "",
      fields: { url: FIELD_RULES.url, timeoutMs: FIELD_RULES.timeoutMs },
    });
  });
});
