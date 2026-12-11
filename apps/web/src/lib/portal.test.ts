import { describe, expect, it } from "vitest";
import { parseFaceMode } from "./face-mode.ts";
import {
  PORTAL_CATEGORY_PRESETS,
  PORTAL_HEALTH_BADGE,
  PORTAL_ICON_OPTIONS,
  appsSearchFrom,
  asUserPreviewCookieString,
  collectPortalCategoryTabs,
  filterPortalApps,
  isAsUserPreviewCookie,
  isForbiddenSearch,
  myFeedbackSearchFrom,
  portalAvatarLetter,
  portalDisplayName,
  portalHealthDotClass,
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
  it("应用大厅 forbidden=1 与 open=<projectId> 参数解析", () => {
    expect(isForbiddenSearch(appsSearchFrom({ forbidden: "1" }))).toBe(true);
    expect(isForbiddenSearch(appsSearchFrom({ forbidden: 1 }))).toBe(true);
    expect(isForbiddenSearch(appsSearchFrom({ forbidden: "0" }))).toBe(false);
    expect(isForbiddenSearch(appsSearchFrom({}))).toBe(false);
    expect(appsSearchFrom({ open: "  proj-123  " })).toEqual({ open: "proj-123" });
    expect(appsSearchFrom({ open: "   " })).toEqual({});
    expect(appsSearchFrom({ forbidden: "1", open: "proj-123" })).toEqual({
      forbidden: "1",
      open: "proj-123",
    });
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

  it("健康七态映射到 StatusBadge 色调与圆点语义类", () => {
    expect(PORTAL_HEALTH_BADGE.healthy).toMatchObject({ tone: "ok", label: "正常" });
    expect(PORTAL_HEALTH_BADGE.unhealthy).toMatchObject({ tone: "fail", label: "异常" });
    expect(portalHealthDotClass("healthy")).toBe("bg-success");
    expect(portalHealthDotClass("unhealthy")).toBe("bg-destructive");
    expect(portalHealthDotClass("stopped")).toBe("bg-destructive");
    expect(portalHealthDotClass("unreachable")).toBe("bg-destructive");
    expect(portalHealthDotClass("unknown")).toBe("bg-ink-4");
    expect(PORTAL_ICON_OPTIONS).toHaveLength(18);
    expect(PORTAL_CATEGORY_PRESETS).toHaveLength(5);
  });
});

describe("企业业务域分组芯片与即时关键词搜索（2026-12-11 T-0124 设计 §4.5）", () => {
  const sampleApps = [
    {
      displayName: "合同台账",
      slug: "crm-contracts",
      description: "客户订单与回款跟踪",
      category: "销售与合同",
    },
    {
      displayName: "需求看板",
      slug: "prd-board",
      description: "迭代排期管理",
      category: "产品与研发",
    },
    {
      displayName: "法务印章",
      slug: "legal-seal",
      description: "用印审批流",
      category: "法务合规",
    },
    {
      displayName: "公告栏",
      slug: "notice-wall",
      description: "内部通知发布",
      category: "",
    },
  ];

  it("collectPortalCategoryTabs 按五大预设价值链序 + 自定义字典序排列，混合未分组时追加 其他/未分组", () => {
    const tabs = collectPortalCategoryTabs(sampleApps);
    expect(tabs.map((t) => `${t.label}:${String(t.count)}`)).toEqual([
      "全部:4",
      "产品与研发:1",
      "销售与合同:1",
      "法务合规:1",
      "其他/未分组:1",
    ]);

    const onlyUncategorized = collectPortalCategoryTabs([{ category: "" }, { category: "" }]);
    expect(onlyUncategorized.map((t) => t.label)).toEqual(["全部"]);

    const allCategorized = collectPortalCategoryTabs([
      { category: "财务与人力" },
      { category: "产品与研发" },
    ]);
    expect(allCategorized.map((t) => t.label)).toEqual(["全部", "产品与研发", "财务与人力"]);
  });

  it("filterPortalApps 同时支持分组芯片与中文名/简介/分组/短名不区分大小写搜索", () => {
    expect(filterPortalApps(sampleApps, "", { kind: "all" })).toHaveLength(4);
    expect(
      filterPortalApps(sampleApps, "", { kind: "category", category: "销售与合同" }).map(
        (a) => a.slug,
      ),
    ).toEqual(["crm-contracts"]);
    expect(filterPortalApps(sampleApps, "", { kind: "uncategorized" }).map((a) => a.slug)).toEqual([
      "notice-wall",
    ]);
    expect(filterPortalApps(sampleApps, "CRM", { kind: "all" }).map((a) => a.slug)).toEqual([
      "crm-contracts",
    ]);
    expect(filterPortalApps(sampleApps, "用印", { kind: "all" }).map((a) => a.slug)).toEqual([
      "legal-seal",
    ]);
    expect(filterPortalApps(sampleApps, "法务", { kind: "all" }).map((a) => a.slug)).toEqual([
      "legal-seal",
    ]);
  });
});
