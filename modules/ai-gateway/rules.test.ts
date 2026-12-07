import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  addUtcDays,
  appChangesOf,
  baseUrlProblem,
  computeHealthOverall,
  configChangesOf,
  diffUtcDays,
  isCredentialSet,
  lookupCredential,
  normalizeBaseUrl,
  normalizeCapability,
  normalizeModels,
  normalizeSlug,
  parseUpstreamModels,
  providerChangesOf,
  resolveRelayRoute,
  rewriteRelayBody,
  utcDayOf,
} from "./rules.ts";
import { isValidApiKeyEnvVar, isValidName, isValidNote, isValidUtcDay } from "./url.ts";

describe("总配置缺省值与变更差异（GW-07、GW-08）", () => {
  it("代码内唯一缺省值符合规格", () => {
    expect(DEFAULT_CONFIG).toEqual({
      enabled: false,
      defaultProviderId: null,
      defaultCapability: "text",
      strictModels: false,
    });
  });

  it("configChangesOf 仅输出真变了的键，无变化回 undefined", () => {
    expect(configChangesOf(DEFAULT_CONFIG, { ...DEFAULT_CONFIG })).toBeUndefined();
    expect(
      configChangesOf(DEFAULT_CONFIG, { ...DEFAULT_CONFIG, enabled: true, strictModels: true }),
    ).toEqual({
      enabled: { from: false, to: true },
      strictModels: { from: false, to: true },
    });
  });

  it("providerChangesOf 与 appChangesOf 无变化回 undefined", () => {
    const base = {
      name: "主上游",
      baseUrl: "https://api.example.com/v1",
      apiKeyEnvVar: "AI_GATEWAY_KEY_MAIN",
      supportsStreamUsage: true,
      models: ["a", "b"],
    };
    expect(providerChangesOf(base, { ...base, models: ["a", "b"] })).toBeUndefined();
    expect(providerChangesOf(base, { ...base, models: ["a", "c"] })).toEqual({
      models: { from: ["a", "b"], to: ["a", "c"] },
    });
    expect(
      appChangesOf(
        { displayName: "Demo", quotaDaily: 100 },
        { displayName: "Demo", quotaDaily: 100 },
      ),
    ).toBeUndefined();
    expect(
      appChangesOf(
        { displayName: "Demo", quotaDaily: 100 },
        { displayName: "Demo", quotaDaily: null },
      ),
    ).toEqual({
      quotaDaily: { from: 100, to: null },
    });
  });
});

describe("供应商地址、短名、模型与凭据环境变量白名单（GW-10、GW-11、GW-18）", () => {
  it("baseUrl 校验与规范化", () => {
    expect(baseUrlProblem("https://API.Example.COM:443/v1///")).toBeUndefined();
    expect(normalizeBaseUrl("https://API.Example.COM:443/v1///")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeBaseUrl("http://127.0.0.1:80/v1/")).toBe(
      "http://127.0.0.1:80/v1".replace(":80", ""),
    );

    for (const bad of [
      "ftp://example.com/v1",
      "https://user:pass@example.com/v1",
      "https://example.com/v1?k=v",
      "https://example.com/v1#frag",
      "http://example.com/v1\u0000",
      "https://example.com/v1 with space",
      "not-a-url",
      `https://example.com/${"a".repeat(2050)}`,
    ]) {
      expect(baseUrlProblem(bad), bad).toBeDefined();
    }
  });

  it("slug 与 capability 小写归一化并校验", () => {
    expect(normalizeSlug("Provider_A-1")).toBe("provider_a-1");
    expect(normalizeCapability("Vision")).toBe("vision");
    for (const bad of ["", "-lead", "_lead", "has space", "a/b", "a".repeat(41), "中文"]) {
      expect(normalizeSlug(bad), bad).toBeUndefined();
    }
  });

  it("apiKeyEnvVar 严格白名单（GW-11）", () => {
    expect(isValidApiKeyEnvVar("")).toBe(true);
    expect(isValidApiKeyEnvVar("AI_GATEWAY_KEY_MAIN")).toBe(true);
    expect(isValidApiKeyEnvVar("AI_GATEWAY_KEY_LOCAL_1")).toBe(true);
    for (const bad of [
      "DATABASE_URL",
      "OPENAI_API_KEY",
      "NEXUS_SECRET",
      "sk-test-1234",
      "AI_GATEWAY_KEY_",
      "AI_GATEWAY_KEY_lower",
      "AI_GATEWAY_KEY_WITH-DASH",
    ]) {
      expect(isValidApiKeyEnvVar(bad), bad).toBe(false);
    }

    const env = (name: string) =>
      ({
        AI_GATEWAY_KEY_MAIN: "secret-val",
        AI_GATEWAY_KEY_BLANK: "   ",
        DATABASE_URL: "postgres://x",
      })[name];
    expect(lookupCredential("AI_GATEWAY_KEY_MAIN", env)).toBe("secret-val");
    expect(isCredentialSet("AI_GATEWAY_KEY_MAIN", env)).toBe(true);
    expect(isCredentialSet("AI_GATEWAY_KEY_BLANK", env)).toBe(false);
    expect(isCredentialSet("", env)).toBe(false);
    // 防御性白名单：即使绕过 schema 也不读取非白名单环境变量
    expect(lookupCredential("DATABASE_URL", env)).toBeUndefined();
  });

  it("模型清单去空白、去重、字典序排序与名称/备注校验", () => {
    expect(normalizeModels([" gpt-4o ", "claude-3", "gpt-4o", "b-model"])).toEqual([
      "b-model",
      "claude-3",
      "gpt-4o",
    ]);
    expect(isValidName("  主供应商  ")).toBe(true);
    expect(isValidName("   ")).toBe(false);
    expect(isValidName("bad\u0000name")).toBe(false);
    expect(isValidNote("正常备注")).toBe(true);
    expect(isValidNote("a\nb")).toBe(false);
    expect(isValidNote("a".repeat(121))).toBe(false);
  });
});

describe("多形态上游模型清单解析（GW-16）", () => {
  it("兼容 OpenAI、Ollama（name 与 model）、裸数组并去重排序", () => {
    expect(parseUpstreamModels({ data: [{ id: "m-b" }, { id: "m-a" }, { id: "m-b" }] })).toEqual([
      "m-a",
      "m-b",
    ]);
    expect(
      parseUpstreamModels({ models: [{ name: "qwen2.5:7b" }, { model: "llama3:8b" }] }),
    ).toEqual(["llama3:8b", "qwen2.5:7b"]);
    expect(parseUpstreamModels([{ id: "z" }, { id: "a" }])).toEqual(["a", "z"]);
    expect(parseUpstreamModels({ data: [] })).toEqual([]);
    expect(parseUpstreamModels({ unknown: true })).toBeUndefined();
    expect(parseUpstreamModels("plain")).toBeUndefined();
    expect(parseUpstreamModels(null)).toBeUndefined();
  });
});

describe("能力路由解析、参数补缺与流式用量注入（GW-23、GW-24、GW-37）", () => {
  const routes = [
    {
      capability: "text",
      model: "real-text",
      providerId: "p1",
      params: { temperature: 0.7, max_tokens: 1000 },
    },
    { capability: "vision", model: "real-vision", providerId: null, params: { top_p: 0.9 } },
  ];

  it("命中能力、严格模式拒收、宽限模式改写与空路由透传", () => {
    expect(
      resolveRelayRoute("Vision", routes, {
        defaultProviderId: "p0",
        defaultCapability: "text",
        strictModels: true,
      }),
    ).toMatchObject({
      ok: true,
      mode: "routed",
      capability: "vision",
      model: "real-vision",
      providerId: "p0",
      note: "",
    });

    expect(
      resolveRelayRoute("gpt-4", routes, {
        defaultProviderId: "p0",
        defaultCapability: "text",
        strictModels: true,
      }),
    ).toEqual({ ok: false, allowed: ["text", "vision"] });

    expect(
      resolveRelayRoute("gpt-4", routes, {
        defaultProviderId: "p0",
        defaultCapability: "text",
        strictModels: false,
      }),
    ).toMatchObject({
      ok: true,
      capability: "text",
      model: "real-text",
      providerId: "p1",
      note: "coerced:gpt-4->text",
    });

    expect(
      resolveRelayRoute("raw-model", [], {
        defaultProviderId: "p0",
        defaultCapability: "text",
        strictModels: true,
      }),
    ).toMatchObject({
      ok: true,
      mode: "passthrough",
      capability: "",
      model: "raw-model",
      providerId: "p0",
    });
  });

  it("参数补缺不覆盖（含 0 值）与 stream_options 自动注入", () => {
    const rewritten = rewriteRelayBody(
      {
        model: "text",
        temperature: 0,
        stream: true,
        stream_options: { custom: 1 },
        tools: [{ type: "function" }],
      },
      {
        path: "/chat/completions",
        mode: "routed",
        model: "real-text",
        defaultParams: { temperature: 0.7, top_p: 0.95, max_tokens: 512 },
        supportsStreamUsage: true,
      },
    );
    expect(rewritten).toEqual({
      model: "real-text",
      temperature: 0,
      top_p: 0.95,
      max_tokens: 512,
      stream: true,
      stream_options: { custom: 1, include_usage: true },
      tools: [{ type: "function" }],
    });

    // responses 不注入 stream_options；supportsStreamUsage=false 也不注入
    const respBody = rewriteRelayBody(
      { model: "text", stream: true },
      {
        path: "/responses",
        mode: "routed",
        model: "real-text",
        defaultParams: {},
        supportsStreamUsage: true,
      },
    );
    expect(respBody.stream_options).toBeUndefined();

    const noUsageBody = rewriteRelayBody(
      { model: "text", stream: true },
      {
        path: "/chat/completions",
        mode: "routed",
        model: "real-text",
        defaultParams: {},
        supportsStreamUsage: false,
      },
    );
    expect(noUsageBody.stream_options).toBeUndefined();
  });
});

describe("健康总体状态与 UTC 日期计算（GW-43、GW-49）", () => {
  it("六态健康汇总准确", () => {
    expect(computeHealthOverall(false, [{ status: "up" }])).toEqual({
      overall: "disabled",
      okProviders: 0,
    });
    expect(computeHealthOverall(true, [])).toEqual({ overall: "unconfigured", okProviders: 0 });
    expect(computeHealthOverall(true, [{ status: "unknown" }])).toEqual({
      overall: "unknown",
      okProviders: 0,
    });
    expect(computeHealthOverall(true, [{ status: "up" }, { status: "up" }])).toEqual({
      overall: "healthy",
      okProviders: 2,
    });
    expect(computeHealthOverall(true, [{ status: "up" }, { status: "down" }])).toEqual({
      overall: "degraded",
      okProviders: 1,
    });
    expect(computeHealthOverall(true, [{ status: "down" }, { status: "unconfigured" }])).toEqual({
      overall: "down",
      okProviders: 0,
    });
  });

  it("UTC 日期校验与跨日运算", () => {
    expect(utcDayOf(new Date("2026-12-06T23:59:59.000Z"))).toBe("2026-12-06");
    expect(addUtcDays("2026-12-06", -6)).toBe("2026-11-30");
    expect(diffUtcDays("2026-11-30", "2026-12-06")).toBe(6);
    expect(isValidUtcDay("2026-02-28")).toBe(true);
    expect(isValidUtcDay("2026-02-29")).toBe(false);
    expect(isValidUtcDay("2026-13-01")).toBe(false);
  });
});
