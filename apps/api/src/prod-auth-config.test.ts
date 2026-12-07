import { describe, expect, it } from "vitest";
import { loadConfig, parseOidcUrl } from "./config.ts";

/**
 * 生产面部署模式与 OIDC 启动配置校验（规格 PA-10、PA-11、PA-24，2026-12-06）。
 */

const VALID_OIDC_ENV = {
  PUBLIC_ORIGIN: "https://nexus.example.test",
  OIDC_ISSUER: "https://idp.example.test/auth/",
  OIDC_CLIENT_ID: "nexus-prod",
  OIDC_CLIENT_SECRET: "client-secret-for-unit-test",
};

describe("NEXUS_FACE_MODE 配置（PA-24）", () => {
  it("缺省为 all，支持 dev 与 prod，非法值启动即失败并点名", () => {
    expect(loadConfig({}).NEXUS_FACE_MODE).toBe("all");
    expect(loadConfig({ NEXUS_FACE_MODE: "dev" }).NEXUS_FACE_MODE).toBe("dev");
    expect(loadConfig({ NEXUS_FACE_MODE: "prod" }).NEXUS_FACE_MODE).toBe("prod");
    for (const bad of ["", "staging", "PROD", "both"]) {
      expect(() => loadConfig({ NEXUS_FACE_MODE: bad }), bad).toThrow(/NEXUS_FACE_MODE/);
    }
  });
});

describe("OIDC 启动配置校验（PA-10、PA-11）", () => {
  it("全缺合法且功能关闭；缺省提供方名称、作用域与回调路径按设计落值", () => {
    const cfg = loadConfig({});
    expect(cfg.oidc).toBeUndefined();
    expect(cfg.OIDC_PROVIDER_NAME).toBe("企业账号");
    expect(cfg.OIDC_SCOPES).toBe("openid profile");
    expect(cfg.OIDC_REDIRECT_PATH).toBe("/signin-oidc");
    expect(cfg.OIDC_AUTO_CLAIM_NON_ADMIN).toBe(false);
  });

  it("全齐合法且规范化去尾斜杠；回调基址优先 OIDC_REDIRECT_BASE，缺省回落 PUBLIC_ORIGIN", () => {
    const fromPublic = loadConfig(VALID_OIDC_ENV);
    expect(fromPublic.oidc).toEqual({
      issuer: "https://idp.example.test/auth",
      clientId: "nexus-prod",
      clientSecret: "client-secret-for-unit-test",
      providerName: "企业账号",
      scopes: "openid profile",
      redirectUri: "https://nexus.example.test/signin-oidc",
      autoClaimNonAdmin: false,
    });

    const explicit = loadConfig({
      ...VALID_OIDC_ENV,
      OIDC_PROVIDER_NAME: "统一身份认证",
      OIDC_SCOPES: "openid   profile   email",
      OIDC_REDIRECT_BASE: "https://apps.example.test/",
      OIDC_REDIRECT_PATH: "/api/v1/auth/oidc/callback",
      OIDC_RELAY_BASE: "http://127.0.0.1:9443/idp/",
      OIDC_AUTO_CLAIM_NON_ADMIN: "true",
    });
    expect(explicit.oidc).toEqual({
      issuer: "https://idp.example.test/auth",
      clientId: "nexus-prod",
      clientSecret: "client-secret-for-unit-test",
      providerName: "统一身份认证",
      scopes: "openid profile email",
      redirectUri: "https://apps.example.test/api/v1/auth/oidc/callback",
      relayBase: "http://127.0.0.1:9443/idp",
      autoClaimNonAdmin: true,
    });
  });

  it("残缺配置（缺任一必填项或缺少回调基址）在启动阶段即抛错并指出缺失项", () => {
    expect(() => loadConfig({ OIDC_ISSUER: "https://idp.example.test" })).toThrow(
      /OIDC_CLIENT_ID.*OIDC_CLIENT_SECRET/,
    );
    expect(() => loadConfig({ OIDC_CLIENT_ID: "cid" })).toThrow(/OIDC_ISSUER.*OIDC_CLIENT_SECRET/);
    expect(() =>
      loadConfig({ OIDC_ISSUER: "https://idp.example.test", OIDC_CLIENT_ID: "cid" }),
    ).toThrow(/OIDC_CLIENT_SECRET/);
    expect(() =>
      loadConfig({
        OIDC_ISSUER: "https://idp.example.test",
        OIDC_CLIENT_ID: "cid",
        OIDC_CLIENT_SECRET: "sec",
      }),
    ).toThrow(/OIDC_REDIRECT_BASE/);
  });

  it("非法 URL、非法协议、带查询串/片段/账号或非法选项启动即失败", () => {
    const badUrls = [
      "ftp://idp.example.test",
      "not-a-url",
      "https://idp.example.test?foo=1",
      "https://idp.example.test#frag",
      "https://user:pass@idp.example.test",
    ];
    for (const bad of badUrls) {
      expect(() => parseOidcUrl(bad), bad).toThrow();
      expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_ISSUER: bad }), bad).toThrow(/OIDC_ISSUER/);
      expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_RELAY_BASE: bad }), bad).toThrow(
        /OIDC_RELAY_BASE/,
      );
    }
    expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_REDIRECT_PATH: "/callback" })).toThrow(
      /OIDC_REDIRECT_PATH/,
    );
    expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_PROVIDER_NAME: "   " })).toThrow(
      /OIDC_PROVIDER_NAME/,
    );
    expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_PROVIDER_NAME: "名".repeat(41) })).toThrow(
      /OIDC_PROVIDER_NAME/,
    );
    expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_SCOPES: "   " })).toThrow(/OIDC_SCOPES/);
    expect(() => loadConfig({ ...VALID_OIDC_ENV, OIDC_AUTO_CLAIM_NON_ADMIN: "maybe" })).toThrow(
      /OIDC_AUTO_CLAIM_NON_ADMIN/,
    );
  });
});
