import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import { explainFailure } from "./failure.ts";
import { projectDocsFailure } from "./project-docs-failure.ts";

const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 400,
  code: "project_docs_path_invalid",
  message: "",
  requestId: "r-1",
  ...patch,
});

/** 设计 10「失败翻译」那张表：七个码，五个有句子、两个由上传队列在内部处理不显示。 */
describe("工程文档的失败翻译（设计 10「失败翻译」，规格 PD-53）", () => {
  it.each([
    ["project_docs_conflict", 409, "已经有同名的了", "换个名字，或者打开原来那个。"],
    [
      "project_docs_not_text",
      422,
      "不是文本文件",
      "这个文件不是 UTF-8 的文本，在这里打不开。可以下载后用别的工具看。",
    ],
    [
      "project_docs_not_found",
      404,
      "这次上传已经结束",
      "服务器上没有这次上传了（可能过了太久）。重新拖一次，会从断点接着传。",
    ],
  ])("%s → %s / %s", (code, status, title, detail) => {
    expect(projectDocsFailure(failure({ code, status }))).toEqual({ title, detail });
  });

  it("路径不对、太大了：服务器给了话就转述它那句（服务器的话是常量句，不带位置）", () => {
    expect(projectDocsFailure(failure({ message: "不能把文件夹移进它自己里面" }))).toEqual({
      title: "路径不对",
      detail: "不能把文件夹移进它自己里面",
    });
    expect(
      projectDocsFailure(
        failure({
          code: "project_docs_too_large",
          status: 413,
          message: "超过了上限 16777216 字节",
        }),
      ),
    ).toEqual({ title: "太大了", detail: "超过了上限 16777216 字节" });
  });

  it("服务器没给话（空的、全是空白）才用页面自己的那句", () => {
    expect(projectDocsFailure(failure({ message: "  " }))).toEqual({
      title: "路径不对",
      detail: "换一个名字或位置再试。",
    });
    expect(projectDocsFailure(failure({ code: "project_docs_too_large", status: 413 }))).toEqual({
      title: "太大了",
      detail: "这个文件超过上限了。",
    });
  });

  it("offset_mismatch、size_mismatch 由上传队列内部处理：不给句子", () => {
    expect(
      projectDocsFailure(failure({ code: "project_docs_offset_mismatch", status: 409 })),
    ).toBeUndefined();
    expect(
      projectDocsFailure(failure({ code: "project_docs_size_mismatch", status: 409 })),
    ).toBeUndefined();
  });

  it("不是这一片的码回 undefined", () => {
    expect(projectDocsFailure(failure({ code: "not_found", status: 404 }))).toBeUndefined();
    expect(projectDocsFailure(failure({ code: "internal_error", status: 500 }))).toBeUndefined();
  });

  it("都是预期内的失败：不带请求号", () => {
    expect(
      projectDocsFailure(failure({ code: "project_docs_conflict", status: 409 }))?.requestId,
    ).toBeUndefined();
  });
});

describe("explainFailure 先问它那一张表", () => {
  it("工程文档的码照它说的；同一个 404，通用的 not_found 仍是 failure.ts 自己那句", () => {
    expect(explainFailure(failure({ code: "project_docs_conflict", status: 409 })).title).toBe(
      "已经有同名的了",
    );
    expect(explainFailure(failure({ code: "not_found", status: 404 })).title).toBe("找不到");
    expect(explainFailure(failure({ code: "internal_error", status: 500 })).title).toBe(
      "服务器出了问题",
    );
  });
});
