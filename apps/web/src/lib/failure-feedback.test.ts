import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import { explainFailure } from "./failure.ts";

// 意见域四个码的翻译（设计 11「失败翻译」，2026-12-03 T-0094）。单独一个文件只因 400 行线：failure.test.ts 已经贴着线。
const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 500,
  code: "internal_error",
  message: "服务器内部错误",
  requestId: "r-1",
  ...patch,
});

/** 意见这一片的四个码（docs/spec/feedback.md 错误码表）：两个 409、一个 429、一个 422。 */
const FEEDBACK_CODES = [
  ["feedback_not_pending", 409, "这条意见不在待分拣"],
  ["feedback_item_queued", 409, "意见已经在队列里"],
  ["feedback_rate_limited", 429, "提得太快了"],
  ["feedback_text_blocked", 422, "任务说明被拦下了"],
] as const;

describe("意见域的四个码（设计 11「失败翻译」）", () => {
  it.each(FEEDBACK_CODES)("意见域的 %s 说得出是哪一种", (code, status, title) => {
    // 服务器没给话时（message 是空的）每个码都有页面自己的一句。
    const text = explainFailure(failure({ status, code, message: "" }));
    expect(text.title).toBe(title);
    expect(text.detail.length).toBeGreaterThan(6);
    // 都是预期内的失败：说清楚怎么办就好，不带请求号。
    expect(text.requestId).toBeUndefined();
  });

  it("不在待分拣：服务器给了话就照它那句（它看得到这条意见此刻的状态），没给指一句「刷新」", () => {
    expect(
      explainFailure(
        failure({ status: 409, code: "feedback_not_pending", message: "它已经进了队列" }),
      ),
    ).toEqual({ title: "这条意见不在待分拣", detail: "它已经进了队列" });
    const own = explainFailure(failure({ status: 409, code: "feedback_not_pending", message: "" }));
    expect(own.detail).toContain("刷新");
    // 全是空白也算没给。
    expect(
      explainFailure(failure({ status: 409, code: "feedback_not_pending", message: "  " })),
    ).toEqual(own);
  });

  it("已在队列里不能再留言：有新情况另提一条；话是页面自己的，不转述服务器", () => {
    const text = explainFailure(
      failure({ status: 409, code: "feedback_item_queued", message: "服务器的话" }),
    );
    expect(text.detail).toContain("另提一条");
    expect(text.detail).not.toBe("服务器的话");
  });

  it("提得太快：等多久照服务器给的秒数，页面不写死 60；说到提交和留言共用一个间隔", () => {
    const limited = failure({ status: 429, code: "feedback_rate_limited" });
    expect(explainFailure(limited, { retryAfterSeconds: 37 })).toEqual({
      title: "提得太快了",
      detail: "请 37 秒后再试。提交和追加留言共用同一个间隔。",
    });
    expect(explainFailure(limited, { retryAfterSeconds: 61 }).detail).toContain("2 分钟后");
    // 服务器没给秒数：不下结论，只说稍后。
    expect(explainFailure(limited).detail).toContain("稍后");
  });

  it("任务说明被拦下：没有入队、哪里都没有留下，改写后再试；话是页面自己的", () => {
    const text = explainFailure(
      failure({ status: 422, code: "feedback_text_blocked", message: "服务器的话" }),
    );
    expect(text.detail).toContain("没有入队");
    expect(text.detail).toContain("哪里都没有留下");
    expect(text.detail).toContain("改写");
    expect(text.detail).not.toBe("服务器的话");
  });
});
