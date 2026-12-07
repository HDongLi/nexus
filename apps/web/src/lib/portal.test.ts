import { describe, expect, it } from "vitest";
import { parseFaceMode } from "./face-mode.ts";
import {
  DEFAULT_ENTRY_CONFIG,
  PORTAL_HEALTH_BADGE,
  PORTAL_ICON_OPTIONS,
  asUserPreviewCookieString,
  appsSearchFrom,
  draftFromEntry,
  explainPortalFailure,
  isAsUserPreviewCookie,
  isDefaultEntry,
  isForbiddenSearch,
  myFeedbackSearchFrom,
  parseEntryDraft,
  portalAvatarLetter,
  portalDisplayName,
  previewEntryUrl,
} from "./portal.ts";

describe("部署面模式解析（AP-12）", () => {
  it("仅认 all、dev、prod 三档，其余回退 all", () => {
    expect(parseFaceMode("all")).toBe("all");
    expect(parseFaceMode("dev")).toBe("dev");
    expect(parseFaceMode("prod")).toBe("prod");
    expect(parseFaceMode("unknown")).toBe("all");
    expect(parseFaceMode(undefined)).toBe("all");
    expect(parseFaceMode(null)).toBe("all");
  });
});

describe("管理员普通用户视角预览 cookie（AP-13 / PA-08）", () => {
  it("准确识别 nx_as_user=1，忽略其他值与近似键名", () => {
    expect(isAsUserPreviewCookie("")).toBe(false);
    expect(isAsUserPreviewCookie("nx_as_user=1")).toBe(true);
    expect(isAsUserPreviewCookie("sid=abc; nx_as_user=1; theme=dark")).toBe(true);
    expect(isAsUserPreviewCookie("nx_as_user=0")).toBe(false);
    expect(isAsUserPreviewCookie("other_nx_as_user=1")).toBe(false);
  });

  it("生成符合规范的同源 cookie 写入与清除串", () => {
    expect(asUserPreviewCookieString(true)).toBe(
      "nx_as_user=1; Path=/; SameSite=Lax; Max-Age=86400",
    );
    expect(asUserPreviewCookieString(false)).toBe("nx_as_user=; Path=/; SameSite=Lax; Max-Age=0");
  });
});

describe("路由 search 解析（AP-13 / R191）", () => {
  it("应用大厅 forbidden=1 参数解析", () => {
    expect(isForbiddenSearch(appsSearchFrom({ forbidden: "1" }))).toBe(true);
    expect(isForbiddenSearch(appsSearchFrom({ forbidden: 1 }))).toBe(true);
    expect(isForbiddenSearch(appsSearchFrom({ forbidden: "0" }))).toBe(false);
    expect(isForbiddenSearch(appsSearchFrom({}))).toBe(false);
  });

  it("我的意见页可选 projectId 预选参数解析", () => {
    expect(myFeedbackSearchFrom({ projectId: " 5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b " })).toEqual({
      projectId: "5f0a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    });
    expect(myFeedbackSearchFrom({ projectId: "" })).toEqual({});
    expect(myFeedbackSearchFrom({ projectId: 123 })).toEqual({});
  });
});

describe("展示名、头像字与健康徽标（AP-13）", () => {
  it("显示名与头像字回落规则", () => {
    expect(portalDisplayName({ displayName: "工单系统", slug: "tickets" })).toBe("工单系统");
    expect(portalDisplayName({ displayName: "", slug: "tickets" })).toBe("tickets");
    expect(portalAvatarLetter({ avatar: "工", displayName: "工单系统", slug: "tickets" })).toBe(
      "工",
    );
    expect(portalAvatarLetter({ avatar: "", displayName: "工单系统", slug: "tickets" })).toBe("工");
    expect(portalAvatarLetter({ avatar: "", displayName: "", slug: "tickets" })).toBe("t");
  });

  it("健康七态映射到 StatusBadge 色调与中文文案", () => {
    expect(PORTAL_HEALTH_BADGE.healthy).toMatchObject({ tone: "ok", label: "正常" });
    expect(PORTAL_HEALTH_BADGE.unhealthy).toMatchObject({ tone: "fail", label: "异常" });
    expect(PORTAL_HEALTH_BADGE.stopped).toMatchObject({ tone: "fail", label: "异常" });
    expect(PORTAL_HEALTH_BADGE.unreachable).toMatchObject({ tone: "fail", label: "异常" });
    expect(PORTAL_HEALTH_BADGE.unknown).toMatchObject({ tone: "neutral", label: "未知" });
    expect(PORTAL_ICON_OPTIONS).toHaveLength(18);
  });
});

describe("入口编辑草稿校验与预览（AP-02、AP-06、AP-07）", () => {
  it("默认草稿通过校验并回落 /<slug>/ 预览", () => {
    const draft = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    expect(isDefaultEntry(DEFAULT_ENTRY_CONFIG)).toBe(true);
    expect(previewEntryUrl("Demo-App", draft)).toBe("/demo-app/");
    expect(parseEntryDraft(draft)).toEqual({ ok: true, value: DEFAULT_ENTRY_CONFIG });
  });

  it("子路径模式拦截非法字符与保留前缀，切换模式自动清空另一侧字段", () => {
    const base = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    const reserved = parseEntryDraft({ ...base, subpath: "api/demo" });
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.errors.subpath).toContain("保留前缀");

    const invalid = parseEntryDraft({ ...base, subpath: "/leading-slash" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.errors.subpath).toBeDefined();

    const clean = parseEntryDraft({
      ...base,
      subpath: "team/crm",
      externalUrl: "https://ignored.example.com/",
    });
    expect(clean).toEqual({
      ok: true,
      value: { ...DEFAULT_ENTRY_CONFIG, subpath: "team/crm", externalUrl: "" },
    });
  });

  it("外部链接模式放行 https 与本地/内网 http，拦截公网明文 http 与脚本协议", () => {
    const base = { ...draftFromEntry(DEFAULT_ENTRY_CONFIG), entryMode: "external" as const };
    for (const okUrl of [
      "https://app.example.com/",
      "http://localhost:3000/app",
      "http://127.0.0.1:8080/",
      "http://portal.internal/dash",
      "http://printer.local/",
    ]) {
      const parsed = parseEntryDraft({ ...base, externalUrl: okUrl });
      expect(parsed.ok, okUrl).toBe(true);
    }

    for (const badUrl of [
      "",
      "http://app.example.com/",
      "javascript:alert(1)",
      "https://user:pass@app.example.com/",
    ]) {
      const parsed = parseEntryDraft({ ...base, externalUrl: badUrl });
      expect(parsed.ok, badUrl).toBe(false);
      if (!parsed.ok) expect(parsed.errors.externalUrl).toBeDefined();
    }
  });

  it("校验简介码点上限与排序权重整数区间", () => {
    const base = draftFromEntry(DEFAULT_ENTRY_CONFIG);
    const tooLong = parseEntryDraft({ ...base, description: "字".repeat(201) });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.errors.description).toBeDefined();

    const exact = parseEntryDraft({ ...base, description: "🛰".repeat(200) });
    expect(exact.ok).toBe(true);

    for (const badOrder of ["", "1.5", "10001", "-10001", "abc"]) {
      const res = parseEntryDraft({ ...base, sortOrderText: badOrder });
      expect(res.ok, badOrder).toBe(false);
      if (!res.ok) expect(res.errors.sortOrder).toBeDefined();
    }
  });
});

describe("Portal 专属错误翻译", () => {
  it("将三个门户错误码翻译成中文人话，其余回退平台统一翻译并保留 500 requestId", () => {
    expect(
      explainPortalFailure({
        status: 409,
        code: "portal_subpath_taken",
        message: "taken",
        requestId: "r-1",
      }),
    ).toEqual({
      title: "子路径已被占用",
      detail: expect.stringContaining("冲突"),
    });

    expect(
      explainPortalFailure({
        status: 400,
        code: "portal_subpath_reserved",
        message: "reserved",
        requestId: "r-2",
      }),
    ).toEqual({
      title: "子路径命中保留前缀",
      detail: expect.stringContaining("保留前缀"),
    });

    expect(
      explainPortalFailure({
        status: 400,
        code: "portal_insecure_entry_url",
        message: "insecure",
        requestId: "r-3",
      }),
    ).toEqual({
      title: "外部链接不安全",
      detail: expect.stringContaining("https://"),
    });

    expect(
      explainPortalFailure({
        status: 500,
        code: "internal_error",
        message: "boom",
        requestId: "req-portal-500",
      }),
    ).toMatchObject({
      title: "服务器出了问题",
      requestId: "req-portal-500",
    });
  });
});
