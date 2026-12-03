import { describe, expect, it } from "vitest";
import { isCredentialName, nameSegments, ruleInspection, SECRET_RULES } from "./inspection.ts";

/**
 * 检查件的规则层（规格 A-30 的验收）：九类各一例脱敏，防误杀两件套，
 * 正常的配置讨论原样放行。表驱动，不碰数据库。
 */

/** 九类的样例（值都长得就像真凭据；测试里用的是编的）。 */
const SAMPLES: ReadonlyArray<{ type: string; sample: string }> = [
  { type: "anthropic-key", sample: "我的 key 是 sk-ant-api03-abcdefGHIJKLMN1234567890" },
  { type: "openai-key", sample: "sk-proj-abcdefghijklmnopqrst1234 记得换掉" },
  { type: "aws-access-key", sample: "AKIAIOSFODNN7EXAMPLE 是文档里那枚" },
  { type: "github-token", sample: "token ghp_abcdefghijklmnopqrstuvwxyz012345 过期了" },
  { type: "slack-token", sample: "xoxb-123456789012-abcdef 一并撤销" },
  { type: "google-api-key", sample: "AIzaSyA1234567890abcdefghijklmnopqrstuvwx" },
  {
    type: "jwt",
    sample:
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
  },
  {
    type: "private-key-block",
    sample: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----",
  },
  { type: "named-secret", sample: 'smtp_password = "correct-horse-battery-staple"' },
];

describe("九类模式各一例脱敏（A-30）", () => {
  for (const { type, sample } of SAMPLES) {
    it(`${type}：命中一次，命中处换成 [REDACTED:${type}]`, () => {
      const result = ruleInspection(sample, "in", "00000000-0000-4000-8000-000000000001");
      expect(result.verdict).toBe("redacted");
      expect(result.hits).toEqual([{ type, count: 1 }]);
      expect(result.text).toContain(`[REDACTED:${type}]`);
      expect(result.text).not.toContain(sample.replace("\n", ""));
    });
  }

  it("九类的名字和次序沿用旧规则表（设计 04「安检」）", () => {
    expect(SECRET_RULES.map((rule) => rule.type)).toEqual([
      "anthropic-key",
      "openai-key",
      "aws-access-key",
      "github-token",
      "slack-token",
      "google-api-key",
      "jwt",
      "private-key-block",
      "named-secret",
    ]);
  });

  it("anthropic 的 key 不被 openai 的宽式子再咬一遍", () => {
    const sample = "sk-ant-api03-abcdefGHIJKLMN1234567890";
    const result = ruleInspection(sample, "in", "00000000-0000-4000-8000-000000000001");
    expect(result.hits).toEqual([{ type: "anthropic-key", count: 1 }]);
  });

  it("多枚命中合并成多条，各计各的数", () => {
    const sample = "AKIAIOSFODNN7EXAMPLE 和 ghp_abcdefghijklmnopqrstuvwxyz012345 一起撤";
    const result = ruleInspection(sample, "in", "00000000-0000-4000-8000-000000000001");
    expect(result.hits).toEqual([
      { type: "aws-access-key", count: 1 },
      { type: "github-token", count: 1 },
    ]);
  });
});

describe("防误杀两件套（named-secret）", () => {
  it("「这个 password 是不是错了」这类讨论不命中", () => {
    const result = ruleInspection(
      "这个 password 是不是错了？",
      "in",
      "00000000-0000-4000-8000-000000000001",
    );
    expect(result.verdict).toBe("passed");
    expect(result.hits).toEqual([]);
  });

  it("值不足 12 个连续 ASCII 不命中", () => {
    const result = ruleInspection(
      'password: "short" 但很安全',
      "in",
      "00000000-0000-4000-8000-000000000001",
    );
    expect(result.verdict).toBe("passed");
  });

  it("值里带中文不命中（第二件）", () => {
    const result = ruleInspection(
      'password: "这是一段超过十二个字符的口令"',
      "in",
      "00000000-0000-4000-8000-000000000001",
    );
    expect(result.verdict).toBe("passed");
  });

  it("值里带日文和谚文也不命中", () => {
    const japanese = ruleInspection(
      'password: "ひらがなのパスワードですね"',
      "in",
      "00000000-0000-4000-8000-000000000001",
    );
    const hangul = ruleInspection(
      'password: "한국어비밀번호열두글자"',
      "in",
      "00000000-0000-4000-8000-000000000001",
    );
    expect(japanese.verdict).toBe("passed");
    expect(hangul.verdict).toBe("passed");
  });

  it("正常的配置讨论原样放行（A-30 的验收）", () => {
    const text = "口令最少 8 位，环境变量用 PASSWORD_MIN_LENGTH 配，数据库连接串别贴进来。";
    const result = ruleInspection(text, "in", "00000000-0000-4000-8000-000000000001");
    expect(result.verdict).toBe("passed");
    expect(result.text).toBe(text);
  });
});

describe("报错不是凭据（规格 IN-21，2026-12-03 T-0095 收紧 named-secret：三件都要成立）", () => {
  /** 设计 12「named-secret 的收紧」的两张表：三行报错不命中，既有的几种赋值照旧命中。 */
  const TIGHTENED: ReadonlyArray<{ sample: string; hit: string | null; why: string }> = [
    {
      sample: "Error: When using --print, --output-format=stream-json requires --verbose",
      hit: null,
      why: "名字 Error 不是凭据名；值带空格",
    },
    {
      sample: "Error: fake-assistant: cannot start (exit 1)",
      hit: null,
      why: "同上；assistant 也不是凭据名",
    },
    { sample: "TypeError: cannot unpack non-iterable NoneType object", hit: null, why: "同上" },
    {
      sample: "KeyError: 'workspace_dir_is_missing'",
      hit: null,
      why: "名字里有 key，但最后一段是 error",
    },
    {
      sample: "Exception: token is expired, please login again",
      hit: null,
      why: "名字不是凭据名；值带空格",
    },
    { sample: "keyboard_layout = us-intl-default", hit: null, why: "keyboard 整段不等于 key" },
    { sample: "monkey = banana-split-42", hit: null, why: "同上" },
    {
      sample: 'password = "correct horse battery staple"',
      hit: null,
      why: "值带空格：引号里的口令短语不认（已知不认，裁决 5）",
    },
    {
      sample: 'smtp_password = "correct-horse-battery-staple"',
      hit: "named-secret",
      why: "名字带前缀",
    },
    {
      sample: "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      hit: "named-secret",
      why: "名字三段里有 secret、key",
    },
    {
      sample: "GITHUB_TOKEN: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      hit: "named-secret",
      why: "整句赋值在前面、更长，先占",
    },
    {
      sample: 'apiKey = "sk-ant-api03-abcdefGHIJKLMN1234567890"',
      hit: "named-secret",
      why: "大小写边界切段得 api、key",
    },
    { sample: "DB_PASSWORD=hunter2hunter2hunter2", hit: "named-secret", why: "" },
    { sample: "pwd: correct-horse-battery", hit: "named-secret", why: "" },
    { sample: "X-Api-Key: abcdefghijklmnopqrstuvwxyz0123", hit: "named-secret", why: "" },
    // 跟在「非凭据名:」后面、或藏在网址里的凭据照旧命中：放过的候选把扫描位置退回值段的开头
    // （2026-12-03 审查 review-12 的 D-01；第 4 片靠宽式子这些是脱敏的，收紧不能是退步）。
    {
      sample: "Error: password=hunter2hunter2hunter2",
      hit: "named-secret",
      why: "报错类名后面跟着真正的赋值",
    },
    {
      sample: "config error: DB_PASSWORD=hunter2hunter2hunter2",
      hit: "named-secret",
      why: "先是 config 不成候选，再是 error 被放过、退回值段",
    },
    { sample: "Exception: token=abcdefghij123456", hit: "named-secret", why: "同上" },
    {
      sample: "https://example.test/reset?token=abcdefghijklmnop&x=1",
      hit: "named-secret",
      why: "https 被放过、退回去，网址查询串里的 token 命中",
    },
    {
      sample: "http://app.example.test/login?password=hunter2hunter2hunter2",
      hit: "named-secret",
      why: "同上",
    },
    {
      sample: "Authorization: Bearer abcdefghijklmnop123456",
      hit: "named-secret",
      why: "名字 authorization 算凭据名；值前带 Bearer",
    },
    {
      sample: "Authorization: Basic dXNlcjpwYXNzd29yZDEyMzQ1",
      hit: "named-secret",
      why: "值前带 Basic（基本认证的值就是口令）",
    },
    {
      sample: 'curl -H "Authorization: Bearer abcdefghijklmnop123456" https://api.example.test/v1',
      hit: "named-secret",
      why: "粘贴的 curl 命令",
    },
    { sample: "https://example.test/docs/getting-started", hit: null, why: "普通网址，没有凭据" },
    { sample: "authorization: required", hit: null, why: "值不足 12 个" },
    // 复核的两处边角：带方案前缀的值要像令牌；方案名小写也认。
    {
      sample: "Authorization: Basic authentication is required for this route",
      hit: null,
      why: "前缀后面是一个英文单词，不像令牌（复核 D-06）",
    },
    {
      sample: "Authorization: Bearer abcdefghijkl",
      hit: null,
      why: "带前缀的值全是字母，不像令牌",
    },
    {
      sample: "authorization: bearer abcdefghijklmnop123456",
      hit: "named-secret",
      why: "方案名小写也认（复核 D-07）",
    },
    // Basic 那一支的门槛是「像 base64 的用户:口令」，不是「有非字母的字符」（复核 D-08）。
    {
      sample: "Authorization: Basic dXNlcjpwYXNz",
      hit: "named-secret",
      why: "user:pass 的 base64 恰好全是字母，照旧认（复核 D-08）",
    },
    {
      sample: "Authorization: Basic YWJjZGVmZ2hpamts",
      hit: null,
      why: "解得开、里面却没有冒号，不像用户:口令",
    },
  ];
  const PROJECT = "00000000-0000-4000-8000-000000000001";

  for (const { sample, hit, why } of TIGHTENED) {
    it(`${hit === null ? "不命中" : `命中 ${hit}`}：${sample}${why === "" ? "" : `（${why}）`}`, () => {
      const result = ruleInspection(sample, "in", PROJECT);
      expect(result.hits.map((h) => h.type)).toEqual(hit === null ? [] : [hit]);
      if (hit === null) {
        expect(result.verdict).toBe("passed");
        expect(result.text).toBe(sample);
      } else {
        expect(result.verdict).toBe("redacted");
        expect(result.text).toContain(`[REDACTED:${hit}]`);
        expect(result.text).not.toBe(sample);
      }
    });
  }

  it("切段按 _、数字、大小写的边界，整段相等才算；最后一段是报错的类名不算", () => {
    expect(nameSegments("apiKey")).toEqual(["api", "key"]);
    expect(nameSegments("AWS_SECRET_ACCESS_KEY")).toEqual(["aws", "secret", "access", "key"]);
    expect(nameSegments("DB_PWD")).toEqual(["db", "pwd"]);
    expect(nameSegments("KeyError")).toEqual(["key", "error"]);
    expect(nameSegments("X-Api-Key")).toEqual(["x", "api", "key"]);
    expect(isCredentialName("smtp_password")).toBe(true);
    expect(isCredentialName("apiKey")).toBe(true);
    expect(isCredentialName("X-Api-Key")).toBe(true);
    expect(isCredentialName("Authorization")).toBe(true);
    expect(isCredentialName("keyboard_layout")).toBe(false);
    expect(isCredentialName("monkey")).toBe(false);
    expect(isCredentialName("KeyError")).toBe(false);
    expect(isCredentialName("TypeError")).toBe(false);
    expect(isCredentialName("Error")).toBe(false);
  });

  it("放过之后退回值段：报错类名后面的赋值、网址查询串里的凭据、带 Bearer 的请求头，脱敏后的样子（review-12 的 D-01）", () => {
    // 「名字=值」整段换成记号（名字也算凭据的一部分，同第 4 片的做法）。
    expect(ruleInspection("Error: password=hunter2hunter2hunter2", "in", PROJECT).text).toBe(
      "Error: [REDACTED:named-secret]",
    );
    expect(
      ruleInspection("https://example.test/reset?token=abcdefghijklmnop&x=1", "in", PROJECT).text,
    ).toBe("https://example.test/reset?[REDACTED:named-secret]");
    expect(ruleInspection("Authorization: Bearer abcdefghijklmnop123456", "in", PROJECT).text).toBe(
      "[REDACTED:named-secret]",
    );
  });
});
