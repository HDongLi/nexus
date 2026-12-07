import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import { explainFailure, firstFailure, waitingTime } from "./failure.ts";

const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 500,
  code: "internal_error",
  message: "服务器内部错误",
  requestId: "r-1",
  ...patch,
});

/** 身份规格的错误码表里的九个码（docs/spec/identity.md），每个都要有自己的说法。 */
const CODES = [
  ["auth_invalid_credentials", 401, "用户名或口令不对"],
  ["auth_account_disabled", 403, "账号已停用"],
  ["auth_required", 401, "需要登录"],
  ["auth_forbidden", 403, "权限不够"],
  ["csrf_origin_mismatch", 403, "页面地址对不上"],
  ["auth_current_password_wrong", 400, "旧口令不对"],
  ["auth_password_reused", 400, "新口令和旧口令一样"],
] as const;

/** 人员与用户组这一片新加的五个码（docs/spec/people.md 错误码表），都是 409。 */
const PEOPLE_CODES = [
  ["identity_username_taken", "用户名已被占用"],
  ["identity_group_name_taken", "组名已被占用"],
  ["identity_last_admin", "这是最后一个管理员"],
  ["identity_self_change", "不能对自己做这个"],
  ["identity_user_has_projects", "建过工程的账号只能停用"],
] as const;

/** 会话这一片的护栏码（docs/spec/ai-sessions.md 错误码表），都是预期内的失败。 */
const SESSION_CODES = [
  ["sessions_name_taken", "名字已被占用"],
  ["sessions_quota_exceeded", "配额用完了"],
  ["sessions_assistant_unavailable", "助手现在不可用"],
  ["sessions_sandbox_busy", "沙盒正忙"],
  ["sessions_sandbox_nothing_to_merge", "没有可合入的提交"],
  ["sessions_sandbox_closed", "沙盒已收场"],
  ["sessions_sandbox_conflict", "合入撞上冲突"],
  ["sessions_sandbox_unmerged", "沙盒里还有没收尾的活"],
  ["sessions_message_blocked", "发送被拦下了"],
  ["sessions_attachment_too_large", "附件太大"],
] as const;

/** 队列这一片的六个码（docs/spec/queue.md 错误码表，第 5 片接进来）：一个 422，其余都是 409。 */
const QUEUE_CODES = [
  ["queue_text_blocked", 422, "任务说明被拦下了"],
  ["queue_task_closed", 409, "任务已经收场"],
  ["queue_not_queued", 409, "任务不在排队中"],
  ["queue_not_waiting", 409, "任务不在等人"],
  ["queue_not_retryable", 409, "这个任务不能重试"],
  ["queue_sandbox_gone", 409, "沙盒已经被废弃"],
] as const;

/** 服务器登记这一片的三个码（docs/spec/release.md 错误码表，第 6 片第一波接进来，2026-11-30）：都是 409；第三样是话里要说到的事。 */
const SERVER_CODES = [
  // 重名：对话框把这句挪到名字那一栏，正文提醒不分大小写（规格 RL-11）。
  ["servers_name_taken", "服务器名字已被占用", ["不分大小写"]],
  // 还有工程绑着：先移走工程（规格 RL-19）。
  ["servers_has_bindings", "这台服务器上还有工程绑着", ["移走"]],
  // 没配钥匙、没配档案两样原因都说到（规格 RL-14、RL-20）。
  ["servers_unconfigured", "还不能验证连接", ["部署钥匙", "连接档案"]],
] as const;

describe("把失败翻成给人看的话", () => {
  it.each(CODES)("认识的错误码 %s 给出专门的标题和下一步", (code, status, title) => {
    const text = explainFailure(failure({ code, status }));
    expect(text.title).toBe(title);
    expect(text.detail.length).toBeGreaterThan(4);
    // 自己的话，不是服务器那句原样搬过来的。
    expect(text.detail).not.toBe("服务器内部错误");
    // 预期的失败不带请求号：对口令不对这种事，请求号帮不上什么忙，只会占地方。
    expect(text.requestId).toBeUndefined();
  });

  it("锁定：说出还要等多久，秒数取自 details.retryAfterSeconds", () => {
    const locked = failure({ status: 429, code: "auth_locked_out" });
    expect(explainFailure(locked, { retryAfterSeconds: 900 })).toEqual({
      title: "试错次数太多",
      detail: "请 15 分钟后再试。",
    });
    expect(explainFailure(locked, { retryAfterSeconds: 45 }).detail).toBe("请 45 秒后再试。");
    // 899 秒说成 15 分钟：向上取整，宁可让人多等，别让人白跑。
    expect(explainFailure(locked, { retryAfterSeconds: 899 }).detail).toBe("请 15 分钟后再试。");
    expect(explainFailure(locked, { retryAfterSeconds: 1 }).detail).toBe("请 1 秒后再试。");
    expect(explainFailure(locked, { retryAfterSeconds: 1 }).requestId).toBeUndefined();
  });

  it("锁定但服务器没给秒数：不下结论，只说稍后", () => {
    expect(explainFailure(failure({ status: 429, code: "auth_locked_out" }))).toEqual({
      title: "试错次数太多",
      detail: "请稍后再试。",
    });
  });

  it("新口令太短：最短长度是服务器的配置，照服务器的话转述", () => {
    expect(
      explainFailure(
        failure({
          status: 400,
          code: "auth_password_too_weak",
          message: "新口令太短，至少 12 个字符",
        }),
      ),
    ).toEqual({ title: "新口令太短，至少 12 个字符", detail: "换一个更长的。" });
  });

  it("已经不存在的码没有专门的说法：auth_not_wired 落到兜底", () => {
    const text = explainFailure(failure({ status: 501, code: "auth_not_wired" }));
    expect(text.title).toBe("服务器出了问题");
    expect(text.detail).toMatch(/请求号/);
  });

  it("不认识的 5xx 说清楚是服务器的问题，并指向请求号", () => {
    const text = explainFailure(failure({ code: "something_new" }));
    expect(text.title).toBe("服务器出了问题");
    expect(text.detail).toMatch(/请求号/);
    // 要找管理员的失败才带请求号。
    expect(text.requestId).toBe("r-1");
  });

  it("连不上服务器", () => {
    expect(explainFailure(failure({ status: 0, code: "network_error" }))).toEqual({
      title: "连不上服务器",
      detail: "检查网络，稍后重试。",
    });
    // 连都没连上，没有请求号可给（failureOf 填的 unknown 不给人看）。
    expect(explainFailure(failure({ status: 0, code: "network_error" })).requestId).toBeUndefined();
  });

  it("参数不合法时原样转述服务器的说明", () => {
    expect(
      explainFailure(failure({ status: 400, code: "invalid_request", message: "名字太长" })).detail,
    ).toBe("名字太长");
  });

  it.each(PEOPLE_CODES)("人员与用户组的 409 %s 说得出是哪一种（规格 G-41）", (code, title) => {
    const text = explainFailure(failure({ status: 409, code }));
    expect(text.title).toBe(title);
    expect(text.detail.length).toBeGreaterThan(6);
    // 护栏的 409 是预期内的失败：说清楚怎么办就好，不带请求号。
    expect(text.requestId).toBeUndefined();
  });

  it.each(SESSION_CODES)("会话域的 409/422/413 %s 说得出是哪一种", (code, title) => {
    const text = explainFailure(failure({ status: 409, code }));
    expect(text.title).toBe(title);
    expect(text.detail.length).toBeGreaterThan(6);
    expect(text.requestId).toBeUndefined();
  });

  it("强制废弃被拦：拦下的原因照 details 说，提交数与改动各有说法", () => {
    const text = explainFailure(failure({ status: 409, code: "sessions_sandbox_unmerged" }), {
      commits: 3,
      dirty: true,
    });
    expect(text.detail).toContain("3 个没进默认分支的提交");
    expect(text.detail).toContain("没提交的改动");
    expect(text.detail).toContain("强制废弃");
    expect(
      explainFailure(failure({ status: 409, code: "sessions_sandbox_unmerged" }), { commits: 1 })
        .detail,
    ).toContain("1 个没进默认分支的提交");
    // 服务器没给数的时候不编数字。
    expect(
      explainFailure(failure({ status: 409, code: "sessions_sandbox_unmerged" })).detail,
    ).not.toMatch(/\d/);
  });

  it("会话域两个 5xx：说服务器的事，带请求号", () => {
    for (const code of ["sessions_start_failed", "sessions_merge_failed"] as const) {
      const text = explainFailure(failure({ status: 500, code }));
      expect(text.requestId).toBe("r-1");
      expect(text.detail).toContain("请求号");
    }
    // 合入失败要说到「默认分支没有动」：这是这个码最重要的一句保证。
    expect(
      explainFailure(failure({ status: 500, code: "sessions_merge_failed" })).detail,
    ).toContain("没有动");
  });

  it.each(QUEUE_CODES)(
    "队列域的六个码 %s 说得出是哪一种（docs/spec/queue.md 错误码表）",
    (code, status, title) => {
      // 服务器没给话时（message 是空的）每个码都有页面自己的一句。四个状态对不上的码服务器给了话就照它说，见下面两条。
      const text = explainFailure(failure({ status, code, message: "" }));
      expect(text.title).toBe(title);
      expect(text.detail.length).toBeGreaterThan(6);
      // 都是预期内的失败：说清楚怎么办就好，不带请求号。
      expect(text.requestId).toBeUndefined();
    },
  );

  it("入队被拦和沙盒没了：话里要说清「没有留下」和「先取消再重试」", () => {
    expect(explainFailure(failure({ status: 422, code: "queue_text_blocked" })).detail).toContain(
      "没有入队",
    );
    expect(explainFailure(failure({ status: 409, code: "queue_sandbox_gone" })).detail).toContain(
      "重试",
    );
    // 这两个码的话是页面自己的（怎么办写在里面）：不转述服务器的那句。
    for (const [status, code] of [
      [422, "queue_text_blocked"],
      [409, "queue_sandbox_gone"],
    ] as const)
      expect(explainFailure(failure({ status, code, message: "服务器的话" })).detail).not.toBe(
        "服务器的话",
      );
    // 状态对不上的那三个（重试那一码的固定文案不说刷新）：服务器没给话时指一句「刷新」，页面紧接着的重取会把人带到现状。
    for (const code of ["queue_task_closed", "queue_not_queued", "queue_not_waiting"] as const)
      expect(explainFailure(failure({ status: 409, code, message: "" })).detail).toContain("刷新");
  });

  it("状态对不上的四个码：服务器给了话就照它说的（审查 D-08，2026-11-30 T-0043）", () => {
    // 重试撞上判重键：这条任务正是已取消的，固定文案「只有失败或已取消的任务能重试」会让人以为页面坏了；
    // 服务器说得出是哪一种，标题照旧、正文用它那句。
    expect(
      explainFailure(
        failure({
          status: 409,
          code: "queue_not_retryable",
          message: "同一判重键的另一条任务还没有收场，不能重试",
        }),
      ),
    ).toEqual({ title: "这个任务不能重试", detail: "同一判重键的另一条任务还没有收场，不能重试" });
    for (const [code, title] of [
      ["queue_task_closed", "任务已经收场"],
      ["queue_not_queued", "任务不在排队中"],
      ["queue_not_waiting", "任务不在等人"],
    ] as const) {
      const text = explainFailure(failure({ status: 409, code, message: "服务器看得到的那一句" }));
      expect(text, code).toEqual({ title, detail: "服务器看得到的那一句" });
    }
  });

  it("那四个码服务器没给话（空串、全是空白）：用页面自己的固定文案", () => {
    for (const code of [
      "queue_task_closed",
      "queue_not_queued",
      "queue_not_waiting",
      "queue_not_retryable",
    ] as const) {
      const own = explainFailure(failure({ status: 409, code, message: "   " }));
      expect(own.detail.length, code).toBeGreaterThan(6);
      expect(explainFailure(failure({ status: 409, code, message: "" })), code).toEqual(own);
    }
  });

  it.each(SERVER_CODES)(
    "服务器域的三个 409 %s 说得出是哪一种、下一步做什么（docs/spec/release.md 错误码表）",
    (code, title, next) => {
      const text = explainFailure(failure({ status: 409, code }));
      expect(text.title).toBe(title);
      for (const word of next) expect(text.detail).toContain(word);
      // 都是预期内的失败：说清楚怎么办就好，不带请求号。
      expect(text.requestId).toBeUndefined();
    },
  );

  it.each([
    // 编号被占用：换一个编号（设计 04b「错误码」）。
    ["sessions_assistant_taken", "编号已被占用", ["编号"]],
    // 还有会话在用：先收起会话；对话记录还在这件事要说到（设计 04b「页面」）。
    ["sessions_assistant_in_use", "还有会话在用这个助手", ["收起", "对话记录"]],
  ] as const)(
    "助手管理的两个 409 %s 说得出是哪一种、下一步做什么（设计 04b，2026-12-02 T-0069）",
    (code, title, next) => {
      const text = explainFailure(failure({ status: 409, code }));
      expect(text.title).toBe(title);
      for (const word of next) expect(text.detail).toContain(word);
      // 都是预期内的失败：说清楚怎么办就好，不带请求号。
      expect(text.requestId).toBeUndefined();
    },
  );

  it("工程域的三个码各有自己的说法（docs/spec/projects.md 错误码表）", () => {
    expect(explainFailure(failure({ status: 409, code: "projects_slug_taken" }))).toEqual({
      title: "短名已被占用",
      detail: "换一个短名再试。",
    });
    expect(explainFailure(failure({ status: 403, code: "projects_forbidden" }))).toEqual({
      title: "权限不够",
      detail: "只有创建者和管理员能改这个工程。",
    });
    const creation = explainFailure(failure({ status: 500, code: "projects_creation_failed" }));
    expect(creation.title).toBe("工程没有建成");
    // 建仓失败是服务器的事，要找管理员，带请求号。
    expect(creation.requestId).toBe("r-1");
    expect(creation.detail).toContain("没有留下");
  });

  it("不认识的 4xx 原样转述服务器的话", () => {
    expect(explainFailure(failure({ status: 409, code: "teapot", message: "我是茶壶" }))).toEqual({
      title: "没有成功",
      detail: "我是茶壶",
      requestId: "r-1",
    });
  });

  it.each([
    ["oidc_not_configured", 404, "未启用企业登录"],
    ["oidc_absorb_source_invalid", 409, "源账号不符合并号条件"],
    ["oidc_target_already_linked", 409, "目标账号已绑定同来源 SSO"],
  ] as const)(
    "生产面 OIDC 新增错误码 %s 经 explainFailure 翻译（PA-12、PA-21）",
    (code, status, title) => {
      const text = explainFailure(failure({ status, code }));
      expect(text.title).toBe(title);
      expect(text.detail.length).toBeGreaterThan(6);
      expect(text.requestId).toBeUndefined();
    },
  );

  it.each([
    ["ai_gateway_disabled", 503, "AI 网关已停用", false],
    ["ai_gateway_provider_unconfigured", 503, "上游供应商未就绪", false],
    ["ai_gateway_provider_slug_taken", 409, "供应商短名已被占用", false],
    ["ai_gateway_provider_in_use", 409, "供应商正在使用中", false],
    ["ai_gateway_provider_models_conflict", 409, "模型清单与现有路由冲突", false],
    ["ai_gateway_default_capability_in_use", 409, "默认能力暂不可删除", false],
    ["ai_gateway_app_exists", 409, "应用令牌已存在", false],
    ["ai_gateway_token_invalid", 401, "应用令牌无效", false],
    ["ai_gateway_unknown_capability", 400, "未登记的能力名", false],
    ["ai_gateway_quota_exceeded", 429, "今日令牌配额已用尽", false],
    ["ai_gateway_overloaded", 503, "AI 网关正忙", false],
    ["ai_gateway_payload_too_large", 413, "请求体超过上限", false],
    ["ai_gateway_upstream_unreachable", 502, "无法连接上游供应商", true],
    ["ai_gateway_upstream_timeout", 504, "上游供应商响应超时", true],
  ] as const)(
    "AI 网关错误码 %s 经 explainFailure 翻译（GW 错误码表）",
    (code, status, title, withRequestId) => {
      const text = explainFailure(failure({ status, code, message: "" }));
      expect(text.title).toBe(title);
      expect(text.detail.length).toBeGreaterThan(6);
      expect(text.requestId).toBe(withRequestId ? "r-1" : undefined);
    },
  );
});

describe("firstFailure", () => {
  const lost = failure({ status: 0, code: "network_error" });
  const taken = failure({ status: 404, code: "not_found" });

  it("几处取数里第一个失败的说明；都取到了、或者还没取回，是 null", () => {
    expect(firstFailure(undefined, { ok: true }, undefined)).toBeNull();
    expect(firstFailure()).toBeNull();
    // 失败排在前面的先说，后面还有失败也不重复说。
    expect(firstFailure(undefined, { ok: false, failure: taken, details: {} })).toEqual(
      explainFailure(taken),
    );
    expect(
      firstFailure(
        { ok: true },
        { ok: false, failure: lost, details: {} },
        { ok: false, failure: taken, details: {} },
      ),
    ).toEqual({ title: "连不上服务器", detail: "检查网络，稍后重试。" });
  });
});

describe("waitingTime", () => {
  it.each([
    [undefined, "稍后"],
    [0, "稍后"],
    [1, "1 秒后"],
    [59, "59 秒后"],
    [60, "1 分钟后"],
    [61, "2 分钟后"],
    [900, "15 分钟后"],
  ] as const)("%s 秒 → %s", (seconds, text) => {
    expect(waitingTime(seconds)).toBe(text);
  });
});
