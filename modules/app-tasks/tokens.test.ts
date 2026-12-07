import { describe, expect, it } from "vitest";
import {
  APP_TASK_TOKEN_DISPLAY_PREFIX_LENGTH,
  APP_TASK_TOKEN_MAX_LENGTH,
  APP_TASK_TOKEN_PREFIX,
  appTaskSource,
  constantTimeHashEquals,
  extractBearerToken,
  hashAppTaskToken,
  isTokenSyntaxValid,
  issueAppTaskToken,
} from "./tokens.ts";

describe("应用投递令牌生成与格式（AT-05）", () => {
  it("生成 nx_task_ 前缀 51 字符高熵令牌、14 位展示前缀与 64 位小写 SHA-256 散列", () => {
    const first = issueAppTaskToken();
    const second = issueAppTaskToken();

    expect(first.token.startsWith(APP_TASK_TOKEN_PREFIX)).toBe(true);
    expect(first.token).toHaveLength(51);
    expect(first.token).toMatch(/^nx_task_[A-Za-z0-9_-]{43}$/);
    expect(first.tokenPrefix).toBe(first.token.slice(0, APP_TASK_TOKEN_DISPLAY_PREFIX_LENGTH));
    expect(first.tokenPrefix).toHaveLength(14);
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.tokenHash).toBe(hashAppTaskToken(first.token));
    expect(first.token).not.toBe(second.token);
    expect(first.tokenHash).not.toBe(second.tokenHash);
  });
});

describe("Bearer 令牌提取与防崩预检（AT-10）", () => {
  it("合法 Bearer 头按大小写无关匹配提取令牌", () => {
    const issued = issueAppTaskToken();
    expect(extractBearerToken(`Bearer ${issued.token}`)).toBe(issued.token);
    expect(extractBearerToken(`bearer ${issued.token}`)).toBe(issued.token);
    expect(extractBearerToken(`BEARER ${issued.token}`)).toBe(issued.token);
    expect(extractBearerToken(`Bearer ${"a".repeat(APP_TASK_TOKEN_MAX_LENGTH)}`)).toBe(
      "a".repeat(APP_TASK_TOKEN_MAX_LENGTH),
    );
  });

  it("缺失、非 Bearer、空白、控制字符、Unicode 非 ASCII 与超长一律返回 undefined 不抛错", () => {
    const badHeaders: Array<string | undefined> = [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      "Bearer  leading-space",
      "Bearer trailing-space ",
      "Bearer mid space",
      "Basic dXNlcjpwYXNz",
      "Token nx_task_abc",
      "Bearer bad\u0000nul",
      "Bearer bad\nnewline",
      "Bearer bad\ttab",
      "Bearer bad\u007fdel",
      "Bearer bad-中文-token",
      "Bearer bad-\u00b2-latin1",
      "Bearer bad-🚀-emoji",
      `Bearer ${"a".repeat(APP_TASK_TOKEN_MAX_LENGTH + 1)}`,
    ];
    for (const header of badHeaders) {
      expect(extractBearerToken(header), String(header)).toBeUndefined();
    }
    expect(isTokenSyntaxValid("")).toBe(false);
    expect(isTokenSyntaxValid("x".repeat(129))).toBe(false);
  });
});

describe("SHA-256 恒时比对与队列来源标识（AT-04、AT-10、AT-12）", () => {
  it("恒时比对只接受 64 位小写 hex 且准确区分相同与不同散列", () => {
    const a = hashAppTaskToken("nx_task_alpha");
    const b = hashAppTaskToken("nx_task_beta");
    expect(constantTimeHashEquals(a, a)).toBe(true);
    expect(constantTimeHashEquals(a, b)).toBe(false);
    expect(constantTimeHashEquals(a.toUpperCase(), a)).toBe(false);
    expect(constantTimeHashEquals("short", a)).toBe(false);
    expect(constantTimeHashEquals("z".repeat(64), a)).toBe(false);
  });

  it("appTaskSource 满足队列 SOURCE_PATTERN 且绝不含密钥或前缀", () => {
    const tokenId = "10000000-0000-4000-8000-0000000000AB";
    const source = appTaskSource(tokenId);
    expect(source).toBe("app-tasks-10000000-0000-4000-8000-0000000000ab");
    expect(source).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(source).not.toBe("api");
    expect(source).not.toContain(APP_TASK_TOKEN_PREFIX);
  });
});
