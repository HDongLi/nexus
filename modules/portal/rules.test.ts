import { describe, expect, it } from "vitest";
import { PORTAL_ENTRY_UPDATED, portalEntryUpdatedPayload } from "./events.ts";
import {
  ALLOWED_ICONS,
  LIMITS,
  RESERVED_SUBPATHS,
  compareAdminApps,
  compareUserApps,
  effectiveSubpathOf,
  isAllowedIcon,
  isInsecureExternalUrl,
  isReservedSubpath,
  resolveEntryUrl,
  sameEntryConfig,
  validateEntryConfig,
  validateExternalUrl,
  validateSubpath,
  zeroGroupWarningOf,
  type EntryConfigLike,
} from "./rules.ts";
import { DEFAULT_ENTRY } from "./shared.ts";

const entry = (overrides: Partial<EntryConfigLike> = {}): EntryConfigLike => ({
  ...DEFAULT_ENTRY,
  ...overrides,
});

describe("子路径格式与保留前缀（AP-06）", () => {
  it.each([
    ["空串（回退工程短名）", ""],
    ["单段小写字母数字", "demo"],
    ["多级子路径与短横线下划线", "team-1/sub_app/v2"],
    ["恰好 128 字符", `a${"b".repeat(127)}`],
  ])("%s → 通过", (_label, value) => {
    expect(validateSubpath(value)).toEqual({ ok: true });
  });

  it.each([
    ["以斜杠开头", "/demo"],
    ["以斜杠结尾", "demo/"],
    ["连续斜杠", "team//demo"],
    ["包含双点", "team/../demo"],
    ["包含点号", "team/v1.0"],
    ["包含大写字母", "Demo"],
    ["以短横线开头", "-demo"],
    ["以下划线开头", "_demo"],
    ["包含空格", "my app"],
    ["包含控制字符", "demo\napp"],
    ["超过 128 字符", `a${"b".repeat(128)}`],
  ])("%s → 格式不合法", (_label, value) => {
    expect(validateSubpath(value)).toEqual({ ok: false, reason: "invalid" });
  });

  it("全部 22 个平台保留前缀及其下级子路径均被拦为 reserved", () => {
    expect(RESERVED_SUBPATHS).toHaveLength(22);
    for (const prefix of RESERVED_SUBPATHS) {
      expect(isReservedSubpath(prefix), prefix).toBe(true);
      expect(validateSubpath(prefix), prefix).toEqual({
        ok: false,
        reason: "reserved",
        segment: prefix,
      });
      expect(validateSubpath(`${prefix}/demo`), `${prefix}/demo`).toEqual({
        ok: false,
        reason: "reserved",
        segment: prefix,
      });
    }
    expect(validateSubpath("my-api/demo")).toEqual({ ok: true });
    expect(validateSubpath("demo/api")).toEqual({ ok: true });
  });
});

describe("外部链接安全校验与公网明文拦截（AP-07）", () => {
  it.each([
    ["公网 https", "https://app.example.com/"],
    ["公网 https 带路径查询锚点", "https://app.example.com/dash/v1?tab=2#top"],
    ["http localhost", "http://localhost:3000/"],
    ["http 子域 localhost", "http://demo.localhost:8080/app"],
    ["http IPv4 回环", "http://127.0.0.1:8080/app"],
    ["http 127 网段回环", "http://127.0.0.2/"],
    ["http IPv6 回环", "http://[::1]:3000/"],
    ["http .local 私有后缀", "http://demo.local:8000/"],
    ["http .internal 私有后缀", "http://svc.cluster.internal/api"],
  ])("%s → 通过", (_label, url) => {
    expect(validateExternalUrl(url)).toEqual({ ok: true });
    expect(isInsecureExternalUrl(url)).toBe(false);
  });

  it.each([
    ["公网明文 http 域名", "http://app.example.com/"],
    ["公网明文 http IP", "http://93.184.216.34/"],
    ["裸主机名 local", "http://local/"],
    ["伪装后缀 .local.example.com", "http://app.local.example.com/"],
    ["伪装后缀 .internal.example.com", "http://app.internal.example.com/"],
    ["未指定地址 0.0.0.0", "http://0.0.0.0:8080/"],
    ["javascript 协议", "javascript:alert(1)"],
    ["data 协议", "data:text/html,<h1>hi</h1>"],
    ["ftp 协议", "ftp://files.example.com/"],
    ["file 协议", "file:///etc/hosts"],
  ])("%s → 拦截为 insecure", (_label, url) => {
    expect(validateExternalUrl(url)).toEqual({ ok: false, reason: "insecure" });
    expect(isInsecureExternalUrl(url)).toBe(true);
  });

  it.each([
    ["空串", ""],
    ["相对路径", "/demo/"],
    ["非 URL 文本", "not-a-url"],
    ["超过 512 字符", `https://app.example.com/${"a".repeat(500)}`],
    ["含空白字符", "https://app.example.com/a b"],
    ["含换行控制字符", "https://app.example.com/\nfoo"],
    ["带内嵌用户名口令", "https://user:pass@app.example.com/"],
    ["带空账密 @", "https://@app.example.com/"],
  ])("%s → 拦截为 invalid", (_label, url) => {
    expect(validateExternalUrl(url)).toEqual({ ok: false, reason: "invalid" });
    expect(isInsecureExternalUrl(url)).toBe(false);
  });
});

describe("入口配置整体验证与默认推导（AP-02、AP-05、AP-08）", () => {
  it("图标白名单、200 码点简介（含四字节表情）、排序范围与跨字段互斥", () => {
    for (const icon of ALLOWED_ICONS) {
      expect(isAllowedIcon(icon), icon).toBe(true);
      expect(validateEntryConfig(entry({ icon }))).toEqual({ ok: true });
    }
    expect(validateEntryConfig(entry({ icon: "evil-icon" }))).toMatchObject({
      ok: false,
      kind: "invalid",
      field: "icon",
    });

    expect(validateEntryConfig(entry({ description: "😀".repeat(LIMITS.descriptionMax) }))).toEqual(
      { ok: true },
    );
    expect(
      validateEntryConfig(entry({ description: "😀".repeat(LIMITS.descriptionMax + 1) })),
    ).toMatchObject({ ok: false, kind: "invalid", field: "description" });

    expect(validateEntryConfig(entry({ sortOrder: -10_000 }))).toEqual({ ok: true });
    expect(validateEntryConfig(entry({ sortOrder: 10_000 }))).toEqual({ ok: true });
    expect(validateEntryConfig(entry({ sortOrder: 10_001 }))).toMatchObject({
      ok: false,
      kind: "invalid",
      field: "sortOrder",
    });
    expect(validateEntryConfig(entry({ sortOrder: 1.5 }))).toMatchObject({
      ok: false,
      kind: "invalid",
      field: "sortOrder",
    });

    // subpath 模式不允许填 externalUrl；external 模式不允许填 subpath
    expect(
      validateEntryConfig(entry({ entryMode: "subpath", externalUrl: "https://a.example.com/" })),
    ).toMatchObject({ ok: false, kind: "invalid", field: "externalUrl" });
    expect(
      validateEntryConfig(
        entry({ entryMode: "external", subpath: "demo", externalUrl: "https://a.example.com/" }),
      ),
    ).toMatchObject({ ok: false, kind: "invalid", field: "subpath" });
  });

  it("resolveEntryUrl 推导默认与自定义地址，并兜底拦截历史不安全外链", () => {
    expect(effectiveSubpathOf("Demo-App", "")).toBe("demo-app");
    expect(resolveEntryUrl("demo", entry())).toBe("/demo/");
    expect(resolveEntryUrl("demo", entry({ subpath: "team/demo" }))).toBe("/team/demo/");
    expect(
      resolveEntryUrl(
        "demo",
        entry({ entryMode: "external", externalUrl: "https://app.example.com/" }),
      ),
    ).toBe("https://app.example.com/");
    // 历史上直接落库的明文公网地址或 javascript: 绝不透出，回退到 /<slug>/
    expect(
      resolveEntryUrl(
        "demo",
        entry({ entryMode: "external", externalUrl: "http://app.example.com/" }),
      ),
    ).toBe("/demo/");
    expect(
      resolveEntryUrl("demo", entry({ entryMode: "external", externalUrl: "javascript:alert(1)" })),
    ).toBe("/demo/");
  });

  it("sameEntryConfig 精确比对八个字段（含 category）", () => {
    expect(sameEntryConfig(entry(), entry())).toBe(true);
    expect(sameEntryConfig(entry(), entry({ published: false }))).toBe(false);
    expect(sameEntryConfig(entry(), entry({ sortOrder: 1 }))).toBe(false);
    expect(sameEntryConfig(entry(), entry({ description: "说明" }))).toBe(false);
    expect(sameEntryConfig(entry(), entry({ category: "销售与合同" }))).toBe(false);
  });
});

describe("排序、零组授权告警与事件载荷（AP-09、AP-10）", () => {
  it("zeroGroupWarning 仅在已部署且零组时为真", () => {
    expect(zeroGroupWarningOf(true, 0)).toBe(true);
    expect(zeroGroupWarningOf(true, 1)).toBe(false);
    expect(zeroGroupWarningOf(false, 0)).toBe(false);
    expect(zeroGroupWarningOf(false, 2)).toBe(false);
  });

  it("大厅按 sortOrder 升序再按 slug 升序；管理台已部署在前", () => {
    const userItems = [
      { sortOrder: 10, slug: "alpha" },
      { sortOrder: 0, slug: "zebra" },
      { sortOrder: 0, slug: "beta" },
      { sortOrder: -5, slug: "gamma" },
    ];
    expect(userItems.sort(compareUserApps).map((item) => item.slug)).toEqual([
      "gamma",
      "beta",
      "zebra",
      "alpha",
    ]);

    const adminItems = [
      { deployed: false, entry: { sortOrder: -10 }, slug: "aaa" },
      { deployed: true, entry: { sortOrder: 5 }, slug: "bbb" },
      { deployed: true, entry: { sortOrder: 0 }, slug: "zzz" },
      { deployed: true, entry: { sortOrder: 0 }, slug: "ccc" },
      { deployed: false, entry: { sortOrder: 0 }, slug: "ddd" },
    ];
    expect(adminItems.sort(compareAdminApps).map((item) => item.slug)).toEqual([
      "ccc",
      "zzz",
      "bbb",
      "aaa",
      "ddd",
    ]);
  });

  it("portal.entry.updated 载荷严格只允许五个键", () => {
    const id = "10000000-0000-4000-8000-000000000001";
    expect(PORTAL_ENTRY_UPDATED).toBe("portal.entry.updated");
    expect(
      portalEntryUpdatedPayload.safeParse({
        projectId: id,
        actorId: id,
        entryMode: "subpath",
        published: true,
        reset: false,
      }).success,
    ).toBe(true);
    expect(
      portalEntryUpdatedPayload.safeParse({
        projectId: id,
        actorId: id,
        entryMode: "subpath",
        published: true,
        reset: false,
        externalUrl: "https://example.com",
      }).success,
    ).toBe(false);
  });
});
