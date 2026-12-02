import { describe, expect, it } from "vitest";
import { detailsOf } from "./failure-details.ts";

// detailsOf 的测试跟着它搬到了这个文件（2026-12-02 T-0069）：它从 failure.ts 拆了出去，而 failure.test.ts 已到 400 行的上限。
describe("detailsOf", () => {
  const resultWith = (error: unknown) => ({ response: new Response(null, { status: 429 }), error });

  it("从客户端的结果里取出 retryAfterSeconds", () => {
    expect(
      detailsOf(
        resultWith({ error: { code: "auth_locked_out", details: { retryAfterSeconds: 838 } } }),
      ),
    ).toEqual({ retryAfterSeconds: 838 });
  });

  it("从客户端的结果里取出强制废弃的两个数", () => {
    expect(
      detailsOf(
        resultWith({
          error: { code: "sessions_sandbox_unmerged", details: { commits: 2, dirty: false } },
        }),
      ),
    ).toEqual({ commits: 2, dirty: false });
    // 类型不对的不收：不是数字的提交数、不是布尔的改动标记都当没说。
    expect(
      detailsOf(
        resultWith({
          error: { code: "sessions_sandbox_unmerged", details: { commits: "3", dirty: 1 } },
        }),
      ),
    ).toEqual({});
  });

  it("从客户端的结果里取出安检命中的类型和次数（入队被拦时的 details.hits）", () => {
    const hits = [
      { type: "github-token", count: 1 },
      { type: "jwt", count: 2 },
    ];
    expect(
      detailsOf(
        resultWith({ error: { code: "queue_text_blocked", details: { hits: [...hits] } } }),
      ),
    ).toEqual({ hits });
    // 形状不对的条目不收；一条都不剩时给空列表（页面会说服务器没说明命中了什么）。
    expect(
      detailsOf(
        resultWith({
          error: {
            code: "queue_text_blocked",
            details: { hits: [{ type: 3 }, "x", null, { type: "a", count: Number.NaN }] },
          },
        }),
      ),
    ).toEqual({ hits: [] });
    // 不是数组：当没给。
    expect(
      detailsOf(resultWith({ error: { code: "queue_text_blocked", details: { hits: "x" } } })),
    ).toEqual({});
  });

  it("从客户端的结果里取出用例点名的字段和逐条的校验话（400 invalid_request，2026-12-02 T-0069）", () => {
    // 用例给的：details.field 是不合规则的那个字段。
    expect(
      detailsOf(resultWith({ error: { code: "invalid_request", details: { field: "env" } } })),
    ).toEqual({ field: "env" });
    // 校验器给的：details.issues 每条是路径和一句话。
    const issues = [
      { path: "envNames.0", message: "环境变量的名字要像大写标识符" },
      { path: "name", message: "必填" },
    ];
    expect(
      detailsOf(resultWith({ error: { code: "invalid_request", details: { issues } } })),
    ).toEqual({ issues });
    // 形状不对的不收：空串的字段名当没给；issues 里缺路径或缺话的条目不要，一条都不剩给空列表；不是数组当没给。
    expect(detailsOf(resultWith({ error: { details: { field: "" } } }))).toEqual({});
    expect(
      detailsOf(
        resultWith({
          error: {
            details: { issues: [{ path: "env", message: "" }, { path: 3, message: "x" }, "x"] },
          },
        }),
      ),
    ).toEqual({ issues: [] });
    expect(detailsOf(resultWith({ error: { details: { issues: "x" } } }))).toEqual({});
  });

  it("没有 details、不是约定的形状、秒数不是数字：都给空的", () => {
    expect(detailsOf(resultWith({ error: { code: "auth_required" } }))).toEqual({});
    expect(detailsOf(resultWith(null))).toEqual({});
    expect(detailsOf(resultWith("Bad Gateway"))).toEqual({});
    expect(detailsOf(resultWith({ error: { details: { retryAfterSeconds: "soon" } } }))).toEqual(
      {},
    );
    expect(
      detailsOf(resultWith({ error: { details: { retryAfterSeconds: Number.NaN } } })),
    ).toEqual({});
  });
});
