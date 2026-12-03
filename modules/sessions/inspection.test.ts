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
    expect(isCredentialName("keyboard_layout")).toBe(false);
    expect(isCredentialName("monkey")).toBe(false);
    expect(isCredentialName("KeyError")).toBe(false);
    expect(isCredentialName("TypeError")).toBe(false);
    expect(isCredentialName("Error")).toBe(false);
  });
});
