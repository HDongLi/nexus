import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import { dataJobsFailure, type DataJobsExplanation } from "./data-jobs-failure.ts";
import { REASON_SENTENCES, reasonSentence } from "./deploy.ts";
import { explainFailure } from "./failure.ts";

// 数据工单六个失败码的翻译（设计 09「失败翻译」，规格 DJ-78、DJ-79，2026-12-04 T-0090）。
// 单独一个文件只因 400 行线：failure.test.ts 已经贴着线（同 failure-feedback.test.ts 的做法）。
const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 500,
  code: "internal_error",
  message: "",
  requestId: "r-1",
  ...patch,
});

/** 这一张表认得的码：认不得就是测试自己写错了，直接抛。 */
const said = (patch: Partial<ApiFailure>): DataJobsExplanation => {
  const text = dataJobsFailure(failure(patch));
  if (text === undefined) throw new Error(`dataJobsFailure 不认这个码：${String(patch.code)}`);
  return text;
};

/** 设计 09「失败翻译」那张表：五个数据工单自己的码加发布预检的那一个。 */
const TABLE = [
  ["data_jobs_staging_gone", 409, "暂存已清理", "导入的文件已经被清理，请重新上传。"],
  ["data_jobs_not_ready", 409, "还没有成品", "只有已完成的导出才有文件可取。"],
  ["data_jobs_artifact_gone", 410, "成品已过期", "导出的文件过了取走期限，已被清理。请重新导出。"],
  ["data_job_in_flight", 409, "有数据工单还在跑", "等它收场再发布；状态在工程的数据页。"],
] as const;

describe("数据工单的失败翻译（设计 09「失败翻译」）", () => {
  it.each(TABLE)("%s → %s / %s", (code, status, title, detail) => {
    expect(dataJobsFailure(failure({ code, status }))).toEqual({ title, detail });
  });

  it("六句各有自己的标题，六句互不相同", () => {
    const codes = [
      "data_jobs_not_cancellable",
      "data_jobs_not_retryable",
      "data_jobs_staging_gone",
      "data_jobs_not_ready",
      "data_jobs_artifact_gone",
      "data_job_in_flight",
    ] as const;
    const saidAll = codes.map((code) => said({ code, status: 409 }));
    expect(new Set(saidAll.map((text) => text.title)).size).toBe(codes.length);
    expect(new Set(saidAll.map((text) => text.detail)).size).toBe(codes.length);
  });

  it("现在取消不了：服务器给了话就照它那句（它看得到这条工单此刻的状态），没给说「刷新后再看」", () => {
    expect(
      said({ status: 409, code: "data_jobs_not_cancellable", message: "工程正在处理，等它收场" }),
    ).toEqual({ title: "现在取消不了", detail: "工程正在处理，等它收场" });
    expect(
      said({
        status: 409,
        code: "data_jobs_not_cancellable",
        message: "这条工单已经收场了，不能再取消",
      }).detail,
    ).toBe("这条工单已经收场了，不能再取消");
    const own = said({ status: 409, code: "data_jobs_not_cancellable" });
    expect(own).toEqual({ title: "现在取消不了", detail: "它可能已经开始跑了，刷新后再看。" });
    // 全是空白也算没给。
    expect(said({ status: 409, code: "data_jobs_not_cancellable", message: "  " })).toEqual(own);
  });

  it("不能重试：服务器给了话就转述，没给说只有失败或已取消的能重试", () => {
    expect(
      said({
        status: 409,
        code: "data_jobs_not_retryable",
        message: "只有失败或已取消的工单能重试",
      }),
    ).toEqual({ title: "这条工单不能重试", detail: "只有失败或已取消的工单能重试" });
    expect(said({ status: 409, code: "data_jobs_not_retryable" })).toEqual({
      title: "这条工单不能重试",
      detail: "只有失败或已取消的工单能重试。",
    });
  });

  it("其余四句是页面自己的话，不转述服务器", () => {
    expect(
      said({ status: 409, code: "data_jobs_staging_gone", message: "服务器的话" }).detail,
    ).not.toBe("服务器的话");
    expect(
      said({ status: 410, code: "data_jobs_artifact_gone", message: "服务器的话" }).detail,
    ).not.toBe("服务器的话");
    expect(
      said({ status: 409, code: "data_job_in_flight", message: "服务器的话" }).detail,
    ).not.toBe("服务器的话");
  });

  it("都是预期内的失败：不带请求号；不是这一片的码回 undefined", () => {
    for (const [code, status] of TABLE)
      expect(dataJobsFailure(failure({ code, status }))?.requestId).toBeUndefined();
    expect(dataJobsFailure(failure({ code: "not_found", status: 404 }))).toBeUndefined();
    expect(dataJobsFailure(failure({ code: "queue_not_retryable", status: 409 }))).toBeUndefined();
    expect(dataJobsFailure(failure({ code: "internal_error", status: 500 }))).toBeUndefined();
  });
});

describe("explainFailure 先问它那一张表", () => {
  it("数据工单的码照它说的；通用的 not_found 和 5xx 仍是 failure.ts 自己那句", () => {
    expect(explainFailure(failure({ code: "data_jobs_staging_gone", status: 409 })).title).toBe(
      "暂存已清理",
    );
    expect(explainFailure(failure({ code: "data_job_in_flight", status: 409 }))).toEqual({
      title: "有数据工单还在跑",
      detail: "等它收场再发布；状态在工程的数据页。",
    });
    expect(explainFailure(failure({ code: "not_found", status: 404 })).title).toBe("找不到");
    expect(explainFailure(failure({ code: "internal_error", status: 500 })).title).toBe(
      "服务器出了问题",
    );
  });
});

describe("发布确认卡里逐条显示的那一句（规格 RL-35、RL-67）", () => {
  it("第八种原因 data_job_in_flight 在 REASON_SENTENCES 里、说得出是数据工单、和别的七句不一样", () => {
    const sentence = reasonSentence("data_job_in_flight");
    expect(sentence).toBe(REASON_SENTENCES.data_job_in_flight);
    expect(sentence).toContain("数据工单");
    expect(sentence).toContain("等它收场");
    const others = (Object.keys(REASON_SENTENCES) as (keyof typeof REASON_SENTENCES)[])
      .filter((reason) => reason !== "data_job_in_flight")
      .map((reason) => reasonSentence(reason));
    expect(others).not.toContain(sentence);
    expect(Object.keys(REASON_SENTENCES)).toHaveLength(8);
  });
});
