import { eventEnvelope, eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  OIDC_ABSORBED,
  OIDC_AUTO_CLAIMED,
  OIDC_LOGIN_FAILED,
  OIDC_LOGIN_SUCCEEDED,
  oidcAbsorbedPayload,
  oidcAutoClaimedPayload,
  oidcLoginFailedPayload,
  oidcLoginSucceededPayload,
} from "./oidc-events.ts";
import {
  computePkce,
  deriveEffectiveRole,
  newCodeVerifier,
  newOidcState,
  sanitizeNextPath,
  sanitizeOidcDisplayName,
  sanitizeOidcUsername,
  suffixedUsername,
} from "./oidc-helpers.ts";
import { USERNAME_PATTERN } from "./names.ts";

const U1 = "10000000-0000-4000-8000-000000000001";
const U2 = "10000000-0000-4000-8000-000000000002";
const ADMIN = "10000000-0000-4000-8000-000000000009";

describe("角色推导与只降不升预览（PA-08）", () => {
  it("管理员默认 admin，携带 nx_as_user=1 降为 user；普通用户无论何值恒为 user", () => {
    const cases: Array<[boolean, string | undefined, "user" | "admin"]> = [
      [true, undefined, "admin"],
      [true, "", "admin"],
      [true, "0", "admin"],
      [true, "true", "admin"],
      [true, "1", "user"],
      [false, undefined, "user"],
      [false, "1", "user"],
      [false, "0", "user"],
      [false, "admin", "user"],
    ];
    for (const [isAdmin, cookie, expected] of cases) {
      expect(deriveEffectiveRole(isAdmin, cookie), `${String(isAdmin)}:${String(cookie)}`).toBe(
        expected,
      );
    }
  });
});

describe("PKCE S256 与随机状态票生成（PA-12）", () => {
  it("computePkce 符合 RFC 7636 Appendix B 标准向量", () => {
    expect(computePkce("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("随机 state ≥ 24 字节、code_verifier 为 48 字节 base64url 且两次不重复", () => {
    const s1 = newOidcState();
    const s2 = newOidcState();
    expect(Buffer.from(s1, "base64url").byteLength).toBeGreaterThanOrEqual(24);
    expect(s1).not.toBe(s2);
    const v1 = newCodeVerifier();
    const v2 = newCodeVerifier();
    expect(Buffer.from(v1, "base64url").byteLength).toBe(48);
    expect(v1).not.toBe(v2);
  });
});

describe("回跳地址防开放重定向（PA-13）", () => {
  it("非法外链、协议相对、反斜杠、编码斜杠、控制字符与登录自跳一律回落默认落点", () => {
    const rejected = [
      undefined,
      "",
      "https://evil.example",
      "http://evil.example/apps",
      "//evil.example",
      "/\\evil.example",
      "/%2f/evil.example",
      "/%2Fevil.example",
      "/%5cevil.example",
      "/apps\r\nSet-Cookie: a=1",
      "/apps%0d%0aSet-Cookie:a=1",
      "/apps%ZZ",
      "/login",
      "/login?next=/apps",
      "/signin-oidc",
      "/signin-oidc?code=1",
      "/api/v1/auth/oidc/callback",
      "/api/v1/auth/oidc/signin",
    ];
    for (const raw of rejected) {
      expect(sanitizeNextPath(raw, "prod"), `prod:${String(raw)}`).toBe("/apps");
      expect(sanitizeNextPath(raw, "all"), `all:${String(raw)}`).toBe("/");
      expect(sanitizeNextPath(raw, "dev"), `dev:${String(raw)}`).toBe("/");
    }
  });

  it("合法站内相对路径与查询参数、锚点原样保留", () => {
    const accepted = [
      "/",
      "/apps",
      "/my-feedback?projectId=1",
      "/apps/demo#top",
      "/people?q=%E5%BC%A0",
    ];
    for (const raw of accepted) {
      expect(sanitizeNextPath(raw, "prod"), raw).toBe(raw);
      expect(sanitizeNextPath(raw, "all"), raw).toBe(raw);
    }
  });
});

describe("OIDC 候选用户名与显示名清洗（PA-18）", () => {
  it("按 preferred_username → name → sso_<sub前8位> 回落，产出恒过 I-34 规则", () => {
    expect(sanitizeOidcUsername({ sub: "sub123456789", preferredUsername: "alice_01" })).toBe(
      "alice_01",
    );
    expect(
      sanitizeOidcUsername({ sub: "sub123456789", preferredUsername: "bob.lee@example.test" }),
    ).toBe("bob_lee");
    expect(
      sanitizeOidcUsername({ sub: "sub123456789", preferredUsername: "张伟", name: "zhang-wei" }),
    ).toBe("zhang-wei");
    expect(
      sanitizeOidcUsername({ sub: "9f8e7d6c5b4a", preferredUsername: "张伟", name: "张伟" }),
    ).toBe("sso_9f8e7d6c");
    const nonAsciiSub = sanitizeOidcUsername({ sub: "中文主键" });
    expect(nonAsciiSub).toMatch(/^sso_[0-9a-f]{8}$/);
    expect(USERNAME_PATTERN.test(nonAsciiSub)).toBe(true);
  });

  it("撞名后缀始终满足长度上限 64 且通过 I-34 正则", () => {
    const longBase = "a".repeat(64);
    const next = suffixedUsername(longBase, 2);
    expect(next.length).toBe(64);
    expect(next.endsWith("-2")).toBe(true);
    expect(USERNAME_PATTERN.test(next)).toBe(true);
  });

  it("显示名去控制字符与空白并截断至 64 码点，空时回落用户名", () => {
    expect(sanitizeOidcDisplayName({ name: "  张\u0007三  " }, "zhangsan")).toBe("张三");
    expect(sanitizeOidcDisplayName({ name: "   " }, "zhangsan")).toBe("zhangsan");
    expect(Array.from(sanitizeOidcDisplayName({ name: "测".repeat(80) }, "u")).length).toBe(64);
  });
});

describe("四类 OIDC 审计事件名与严格 payload（PA-25）", () => {
  it("四个事件名均过全平台 eventName 与信封校验", () => {
    const names = [OIDC_LOGIN_SUCCEEDED, OIDC_LOGIN_FAILED, OIDC_AUTO_CLAIMED, OIDC_ABSORBED];
    expect(names).toEqual([
      "identity.oidc.login.succeeded",
      "identity.oidc.login.failed",
      "identity.oidc.auto-claimed",
      "identity.oidc.absorbed",
    ]);
    for (const name of names) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(
        eventEnvelope.safeParse({
          type: name,
          source: "identity",
          subject: "alice",
          payload: {},
          occurredAt: "2026-12-06T00:00:00.000Z",
        }).success,
        name,
      ).toBe(true);
    }
  });

  it("严格校验键集：夹带任何凭据或多余键立即拒绝", () => {
    const issuer = "https://idp.example.test";
    const ip = "203.0.113.10";
    expect(
      oidcLoginSucceededPayload.safeParse({ userId: U1, issuer, ip, provisioned: true }).success,
    ).toBe(true);
    expect(
      oidcLoginSucceededPayload.safeParse({
        userId: U1,
        issuer,
        ip,
        provisioned: true,
        access_token: "leak",
      }).success,
    ).toBe(false);

    for (const reason of [
      "invalid_state",
      "provider_denied",
      "token_exchange_failed",
      "userinfo_failed",
      "account_disabled",
    ]) {
      expect(oidcLoginFailedPayload.safeParse({ ip, reason }).success, reason).toBe(true);
    }
    expect(oidcLoginFailedPayload.safeParse({ ip, reason: "not_configured" }).success).toBe(false);
    expect(
      oidcLoginFailedPayload.safeParse({ ip, reason: "invalid_state", codeVerifier: "leak" })
        .success,
    ).toBe(false);

    expect(oidcAutoClaimedPayload.safeParse({ userId: U1, issuer, ip }).success).toBe(true);
    expect(
      oidcAutoClaimedPayload.safeParse({ userId: U1, issuer, ip, clientSecret: "leak" }).success,
    ).toBe(false);

    expect(
      oidcAbsorbedPayload.safeParse({
        sourceUserId: U1,
        sourceUsername: "alice-2",
        targetUserId: U2,
        issuer,
        actorId: ADMIN,
        movedGroupsCount: 2,
      }).success,
    ).toBe(true);
    expect(
      oidcAbsorbedPayload.safeParse({
        sourceUserId: U1,
        sourceUsername: "alice-2",
        targetUserId: U2,
        issuer,
        actorId: ADMIN,
        movedGroupsCount: 2,
        passwordHash: "leak",
      }).success,
    ).toBe(false);
  });
});
