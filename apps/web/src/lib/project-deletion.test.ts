import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import { detailsOf, explainFailure, explainProjectDeleteForbidden } from "./failure.ts";

const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 500,
  code: "internal_error",
  message: "服务器内部错误",
  requestId: "r-1",
  ...patch,
});

/**
 * 删除工程的失败翻译（规格 P-40、P-41、P-48，2026-12-02 T-0079）。从 failure.test.ts 拆出来：
 * 那个文件贴着 400 行的上限，这一个码的用例自己成一个文件。逐条的数据和纯函数在 delete-blocked.test.ts，
 * 这里验的是 failure.ts 把它们接进 explainFailure、detailsOf 的那一段。
 */

/** 删除被挡的五种情形（规格 P-41 的次序）：每一行要说到的两件事——是什么、去哪儿处理（设计 08「页面」）。 */
const DELETE_BLOCKERS = [
  ["session_running", "有会话的助手还在运行", "会话页"],
  ["sandbox_active", "有沙盒还没合入或废弃", "会话页"],
  ["task_open", "有队列任务还没收场", "队列页"],
  ["binding_enabled", "有启用中的发布绑定", "服务器页"],
  ["release_in_flight", "有一次发布还没结束", "服务器页"],
] as const;

describe("删除工程被挡（规格 P-40、P-41，设计 08「页面」）", () => {
  it.each(DELETE_BLOCKERS)("%s：说清是什么、去哪儿处理", (reason, what, where) => {
    const text = explainFailure(failure({ status: 409, code: "projects_delete_blocked" }), {
      reasons: [reason],
    });
    expect(text.title).toBe("这个工程现在删不了");
    // 逐条翻成行：每一条既有「是什么」（照后端那句）也有「去哪儿」（点得出是哪一页）。
    expect(text.lines).toHaveLength(1);
    expect(text.lines?.[0]?.what).toBe(what);
    expect(text.lines?.[0]?.where).toContain(where);
    // 一句版里也说到了是什么。
    expect(text.detail).toContain(what);
    // 预期内的失败：说清楚怎么办就好，不带请求号。
    expect(text.requestId).toBeUndefined();
  });

  it("五种都有：五条，照规格的次序，服务器给了乱序也照规格排", () => {
    const shuffled = [
      "release_in_flight",
      "binding_enabled",
      "task_open",
      "sandbox_active",
      "session_running",
    ] as const;
    const text = explainFailure(failure({ status: 409, code: "projects_delete_blocked" }), {
      reasons: [...shuffled],
    });
    expect(text.lines?.map((line) => line.what)).toEqual(DELETE_BLOCKERS.map(([, what]) => what));
    expect(text.detail).toContain("先处理这些再删");
    // 工程原样：被挡的时候什么都没动，这句话要说。
    expect(text.detail).toContain("什么都没有动");
  });

  it("服务器没给 reasons（形状不合）：不下结论，只说被挡了", () => {
    const text = explainFailure(failure({ status: 409, code: "projects_delete_blocked" }));
    expect(text.title).toBe("这个工程现在删不了");
    expect(text.lines).toEqual([]);
    expect(text.detail).toContain("先处理这些再删");
  });

  it("去哪儿处理的话说到具体做什么，不只是页面的名字", () => {
    const text = explainFailure(failure({ status: 409, code: "projects_delete_blocked" }), {
      reasons: ["session_running", "sandbox_active", "binding_enabled", "release_in_flight"],
    });
    const [session, sandbox, binding, release] = text.lines ?? [];
    expect(session?.where).toMatch(/等这一轮结束|停掉/);
    expect(sandbox?.where).toMatch(/合入.*废弃/);
    expect(binding?.where).toMatch(/管理员.*停用.*移除/);
    expect(release?.where).toMatch(/等它收场/);
  });

  it("删除的对话框里，403 说「删除」：服务器的话优先，没给话用页面自己的", () => {
    const said = explainProjectDeleteForbidden(
      failure({
        status: 403,
        code: "projects_forbidden",
        message: "只有创建者和管理员能删除这个工程",
      }),
    );
    expect(said).toEqual({ title: "权限不够", detail: "只有创建者和管理员能删除这个工程" });
    // 服务器没给话：页面自己的一句也说「删除」，不是「改」。
    const own = explainProjectDeleteForbidden(
      failure({ status: 403, code: "projects_forbidden", message: "" }),
    );
    expect(own.detail).toContain("删除");
    expect(own.detail).not.toContain("能改");
    expect(own.requestId).toBeUndefined();
  });

  it("同一个码在改显示名的对话框里照旧说「改」：两条路互不影响", () => {
    expect(explainFailure(failure({ status: 403, code: "projects_forbidden" })).detail).toBe(
      "只有创建者和管理员能改这个工程。",
    );
  });
});

describe("detailsOf 读删除被挡的 reasons（规格 P-41）", () => {
  const resultWith = (error: unknown) => ({ response: new Response(null, { status: 409 }), error });

  it("取出 details.reasons，只收五个值里的、去重、照表排", () => {
    expect(
      detailsOf(
        resultWith({
          error: {
            code: "projects_delete_blocked",
            details: { reasons: ["session_running", "binding_enabled"] },
          },
        }),
      ),
    ).toEqual({ reasons: ["session_running", "binding_enabled"] });
    // 不认识的值、不是字符串的，都不收；重复的只留一个。
    expect(
      detailsOf(
        resultWith({
          error: {
            code: "projects_delete_blocked",
            details: { reasons: ["session_running", "made_up", 3, null, "", "session_running"] },
          },
        }),
      ),
    ).toEqual({ reasons: ["session_running"] });
  });

  it("不是数组：当没给（页面会说「被挡了」而逐不出是哪几种）", () => {
    expect(
      detailsOf(
        resultWith({ error: { code: "projects_delete_blocked", details: { reasons: "x" } } }),
      ),
    ).toEqual({});
  });
});
