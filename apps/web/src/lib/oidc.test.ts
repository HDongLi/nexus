import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import {
  OIDC_CALLBACK_ERRORS,
  absorbTargetCandidates,
  absorbTargetLabel,
  canAbsorbSource,
  explainOidcCallbackError,
  indexOidcLinksByUser,
  oidcFailure,
  oidcSigninButtonLabel,
  oidcSigninHref,
  type OidcLink,
} from "./oidc.ts";
import type { Account } from "./people.ts";

const makeAccount = (patch: Partial<Account> & Pick<Account, "id" | "username">): Account => ({
  displayName: "",
  isAdmin: false,
  isDisabled: false,
  createdAt: "2026-12-06T00:00:00.000Z",
  passwordChangedAt: "2026-12-06T00:00:00.000Z",
  ...patch,
});

const makeLink = (
  patch: Partial<OidcLink> & Pick<OidcLink, "id" | "userId" | "username" | "issuer" | "subject">,
): OidcLink => ({
  displayName: "",
  hasPassword: false,
  isAdmin: false,
  lastLoginAt: "2026-12-06T08:00:00.000Z",
  ...patch,
});

const failure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 409,
  code: "oidc_absorb_source_invalid",
  message: "服务器的话",
  requestId: "r-oidc-1",
  ...patch,
});

describe("OIDC 回调封闭错误枚举翻译（PA-17、PA-26）", () => {
  it.each(OIDC_CALLBACK_ERRORS)("封闭错误码 %s 返回中文人话且不带请求号", (code) => {
    const explained = explainOidcCallbackError(code);
    expect(explained).not.toBeNull();
    expect(explained?.title.length).toBeGreaterThan(2);
    expect(explained?.detail.length).toBeGreaterThan(6);
    expect(explained?.requestId).toBeUndefined();
  });

  it("设计中点名的两种错误文案准确", () => {
    expect(explainOidcCallbackError("account_disabled")?.detail).toContain(
      "该账号已停用，请联系管理员",
    );
    expect(explainOidcCallbackError("invalid_state")?.detail).toContain(
      "登录状态已过期，请重新点击登录",
    );
  });

  it("未知取值、空串与未提供一律忽略，不把原文回显到页面", () => {
    expect(explainOidcCallbackError(undefined)).toBeNull();
    expect(explainOidcCallbackError("")).toBeNull();
    expect(explainOidcCallbackError("arbitrary_upstream_error")).toBeNull();
    expect(explainOidcCallbackError("<script>alert(1)</script>")).toBeNull();
  });
});

describe("OIDC 失败码翻译（PA-12、PA-21）", () => {
  it.each([
    ["oidc_not_configured", 404, "未启用企业登录"],
    ["oidc_absorb_source_invalid", 409, "源账号不符合并号条件"],
    ["oidc_target_already_linked", 409, "目标账号已绑定同来源 SSO"],
  ] as const)("%s 翻出专属中文提示且不带请求号", (code, status, title) => {
    const explained = oidcFailure(failure({ code, status }));
    expect(explained).toBeDefined();
    expect(explained?.title).toBe(title);
    expect(explained?.detail.length).toBeGreaterThan(6);
    expect(explained?.requestId).toBeUndefined();
  });

  it("无关错误码回 undefined，交回 failure.ts 继续处理", () => {
    expect(oidcFailure(failure({ code: "identity_self_change" }))).toBeUndefined();
    expect(oidcFailure(failure({ code: "not_found", status: 404 }))).toBeUndefined();
  });
});

describe("OIDC 登录地址与按钮文案（PA-13、PA-26）", () => {
  it("同站相对路径编码进 next；外域、反斜杠与认证端点自身一律回落 /", () => {
    expect(oidcSigninHref("/")).toBe("/api/v1/auth/oidc/signin?next=%2F");
    expect(oidcSigninHref("/my-feedback?projectId=1#top")).toBe(
      "/api/v1/auth/oidc/signin?next=%2Fmy-feedback%3FprojectId%3D1%23top",
    );
    for (const bad of [
      "https://evil.example/",
      "//evil.example/steal",
      "/\\evil.example",
      "/login",
      "/signin-oidc",
      "/api/v1/auth/oidc/callback",
      "/api/v1/auth/oidc/signin",
    ]) {
      expect(oidcSigninHref(bad), bad).toBe("/api/v1/auth/oidc/signin?next=%2F");
    }
  });

  it("按钮文案按提供方名称拼接，空白时回落企业账号", () => {
    expect(oidcSigninButtonLabel("企业统一认证")).toBe("使用 企业统一认证 登录");
    expect(oidcSigninButtonLabel("  SSO  ")).toBe("使用 SSO 登录");
    expect(oidcSigninButtonLabel("   ")).toBe("使用 企业账号 登录");
  });
});

describe("人员页 OIDC 绑定索引与并号资格/候选过滤（PA-21、PA-27）", () => {
  const admin = makeAccount({
    id: "u-admin",
    username: "admin",
    displayName: "系统管理员",
    isAdmin: true,
  });
  const localAlice = makeAccount({ id: "u-alice", username: "alice", displayName: "张敏" });
  const jitAlice = makeAccount({ id: "u-alice-2", username: "alice-2", displayName: "张敏" });
  const hybridBob = makeAccount({ id: "u-bob", username: "bob", displayName: "王强" });
  const ssoAdmin = makeAccount({
    id: "u-ops",
    username: "ops-sso",
    displayName: "运维",
    isAdmin: true,
  });
  const disabledLocal = makeAccount({
    id: "u-disabled",
    username: "old-user",
    isDisabled: true,
  });

  const links: OidcLink[] = [
    makeLink({
      id: "l-1",
      userId: jitAlice.id,
      username: jitAlice.username,
      issuer: "https://idp-a.example",
      subject: "sub-alice",
      hasPassword: false,
      isAdmin: false,
    }),
    makeLink({
      id: "l-2",
      userId: hybridBob.id,
      username: hybridBob.username,
      issuer: "https://idp-a.example",
      subject: "sub-bob",
      hasPassword: true,
      isAdmin: false,
    }),
    makeLink({
      id: "l-3",
      userId: ssoAdmin.id,
      username: ssoAdmin.username,
      issuer: "https://idp-b.example",
      subject: "sub-ops",
      hasPassword: false,
      isAdmin: true,
    }),
  ];

  const byUser = indexOidcLinksByUser(links);
  const accounts = [admin, localAlice, jitAlice, hybridBob, ssoAdmin, disabledLocal];

  it("只有无本地口令、非管理员且已绑定 SSO 的纯 JIT 账号允许并号", () => {
    expect(canAbsorbSource(jitAlice, byUser.get(jitAlice.id) ?? [])).toBe(true);
    expect(canAbsorbSource(localAlice, byUser.get(localAlice.id) ?? [])).toBe(false);
    expect(canAbsorbSource(admin, byUser.get(admin.id) ?? [])).toBe(false);
    expect(canAbsorbSource(hybridBob, byUser.get(hybridBob.id) ?? [])).toBe(false);
    expect(canAbsorbSource(ssoAdmin, byUser.get(ssoAdmin.id) ?? [])).toBe(false);
    // 即使 oidc-links 尚未刷新，若本地 account 列表已升级为管理员也立刻禁用并号入口。
    expect(canAbsorbSource({ ...jitAlice, isAdmin: true }, byUser.get(jitAlice.id) ?? [])).toBe(
      false,
    );
  });

  it("目标候选列表排除源账号自身以及同 issuer 已绑定 SSO 的账号，保留不同 issuer 账号", () => {
    const targets = absorbTargetCandidates(jitAlice.id, accounts, byUser);
    expect(targets.map((a) => a.id)).toEqual([
      admin.id,
      localAlice.id,
      ssoAdmin.id,
      disabledLocal.id,
    ]);
  });

  it("目标选项文案清晰呈现显示名、用户名、管理员与停用标记", () => {
    expect(absorbTargetLabel(localAlice)).toBe("张敏（alice）");
    expect(absorbTargetLabel(admin)).toBe("系统管理员（admin） · 管理员");
    expect(absorbTargetLabel(disabledLocal)).toBe("old-user · 已停用");
    expect(
      absorbTargetLabel({
        username: "same",
        displayName: "same",
        isAdmin: true,
        isDisabled: true,
      }),
    ).toBe("same · 管理员 · 已停用");
  });
});
