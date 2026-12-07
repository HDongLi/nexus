import { describe, expect, it } from "vitest";
import {
  APP_TOKEN_PREFIX,
  constantTimeHashEquals,
  extractBearerToken,
  hashAppToken,
  isTokenSyntaxValid,
  issueAppToken,
} from "./tokens.ts";

describe("应用令牌生成与恒时校验（GW-25、GW-29）", () => {
  it("签发 nx_gw_ 前缀 256 位随机熵令牌、12 位前缀与 64 位 SHA-256 散列", () => {
    const first = issueAppToken();
    const second = issueAppToken();
    expect(first.token).toMatch(/^nx_gw_[A-Za-z0-9_-]{43}$/);
    expect(first.token.startsWith(APP_TOKEN_PREFIX)).toBe(true);
    expect(first.tokenPrefix).toBe(first.token.slice(0, 12));
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.tokenHash).toBe(hashAppToken(first.token));
    expect(first.token).not.toBe(second.token);
    expect(first.tokenHash).not.toBe(second.tokenHash);
  });

  it("extractBearerToken 安全拒绝缺失、非 Bearer、非 ASCII/Unicode、控制字符与超长令牌而不抛错", () => {
    const valid = issueAppToken().token;
    expect(extractBearerToken(`Bearer ${valid}`)).toBe(valid);
    expect(extractBearerToken(`bearer ${valid}`)).toBe(valid);

    for (const bad of [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      `Basic ${valid}`,
      `Bearer ${valid} extra`,
      "Bearer token-with-²-superscript",
      "Bearer 中文令牌",
      "Bearer bad\u0000token",
      `Bearer ${"a".repeat(129)}`,
    ]) {
      expect(extractBearerToken(bad), String(bad)).toBeUndefined();
    }
    expect(isTokenSyntaxValid("a".repeat(128))).toBe(true);
    expect(isTokenSyntaxValid("a".repeat(129))).toBe(false);
  });

  it("constantTimeHashEquals 仅接受合法 64 位十六进制摘要", () => {
    const h1 = hashAppToken("nx_gw_test_1");
    const h2 = hashAppToken("nx_gw_test_2");
    expect(constantTimeHashEquals(h1, h1)).toBe(true);
    expect(constantTimeHashEquals(h1, h2)).toBe(false);
    expect(constantTimeHashEquals("not-hex", h1)).toBe(false);
    expect(constantTimeHashEquals(h1, h1.slice(0, 10))).toBe(false);
  });
});
