import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import {
  aiGatewayFailure,
  buildUsageMatrix,
  effectiveProviderOf,
  formatModelsText,
  formatTokenCount,
  gatewayAccessUrls,
  mapFieldIssues,
  mergeRouteSlots,
  overallHealthBadge,
  parseAiGatewayTab,
  parseModelsText,
  parseRouteDraft,
  providerCredentialBadge,
  providerDeleteBlockReason,
  providerDraftOf,
  providerPatchOf,
  providerProbeBadge,
  recordStatusTone,
  routeDraftOf,
  usageSourceLabel,
  type AiGatewayHealth,
  type AiGatewayProvider,
  type AiGatewayRoute,
  type AiGatewayUsageSummary,
} from "./ai-gateway.ts";

const makeFailure = (patch: Partial<ApiFailure>): ApiFailure => ({
  status: 500,
  code: "internal_error",
  message: "",
  requestId: "req-1",
  ...patch,
});

const sampleProvider = (patch: Partial<AiGatewayProvider> = {}): AiGatewayProvider => ({
  id: "11111111-1111-4111-8111-111111111111",
  slug: "local-vllm",
  name: "本地推理",
  baseUrl: "http://127.0.0.1:8000/v1",
  apiKeyEnvVar: "AI_GATEWAY_KEY_LOCAL",
  credentialSet: true,
  supportsStreamUsage: true,
  models: ["model-a", "model-b"],
  isDefault: false,
  referencedCapabilities: [],
  referencedByCount: 0,
  createdAt: "2026-12-06T00:00:00.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
  ...patch,
});

const sampleRoute = (patch: Partial<AiGatewayRoute> = {}): AiGatewayRoute => ({
  capability: "text",
  model: "model-a",
  providerId: null,
  params: { temperature: 0.7 },
  note: "通用文本",
  createdAt: "2026-12-06T00:00:00.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
  ...patch,
});

describe("aiGatewayFailure", () => {
  it("非网关错误码返回 undefined，不干扰其他域翻译", () => {
    expect(aiGatewayFailure(makeFailure({ code: "not_found" }))).toBeUndefined();
  });

  it("优先转述服务器详细说明的错误码在 message 非空时保留细节，为空时回落固定文案", () => {
    const withMsg = aiGatewayFailure(
      makeFailure({
        status: 409,
        code: "ai_gateway_provider_models_conflict",
        message: "新模型清单未包含能力 text 正在使用的模型",
      }),
    );
    expect(withMsg).toEqual({
      title: "模型清单与现有路由冲突",
      detail: "新模型清单未包含能力 text 正在使用的模型",
    });
    const withoutMsg = aiGatewayFailure(
      makeFailure({ status: 409, code: "ai_gateway_provider_models_conflict", message: "   " }),
    );
    expect(withoutMsg?.detail).toContain("补全模型清单");
  });

  it("502/504 上游故障附带 requestId 便于对账日志", () => {
    expect(
      aiGatewayFailure(makeFailure({ status: 502, code: "ai_gateway_upstream_unreachable" })),
    ).toMatchObject({ title: "无法连接上游供应商", requestId: "req-1" });
    expect(
      aiGatewayFailure(makeFailure({ status: 504, code: "ai_gateway_upstream_timeout" })),
    ).toMatchObject({ title: "上游供应商响应超时", requestId: "req-1" });
  });
});

describe("健康态与凭据徽章映射", () => {
  const baseHealth: AiGatewayHealth = {
    enabled: true,
    overall: "healthy",
    totalProviders: 2,
    okProviders: 2,
    checkedAt: "2026-12-07T01:00:00.000Z",
    probes: [],
  };

  it.each([
    ["healthy", 2, 2, "ok", "健康", "2/2", "已联通 2/2 家上游"],
    ["degraded", 1, 2, "warn", "部分异常", "1/2", "已联通 1/2 家上游"],
    ["down", 0, 2, "fail", "异常", "0/2", "已联通 0/2 家上游"],
    ["disabled", 0, 0, "neutral", "已停用", "停用", "AI 网关已停用"],
    ["unconfigured", 0, 0, "neutral", "未配置", "未配", "尚未配置可用上游供应商"],
    ["unknown", 0, 1, "neutral", "巡检中", "待探", "正在等待巡检结果"],
  ] as const)(
    "overall=%s 映射到 (%s, %s, %s)",
    (overall, okProviders, totalProviders, tone, label, navLabel, title) => {
      expect(overallHealthBadge({ ...baseHealth, overall, okProviders, totalProviders })).toEqual({
        tone,
        label,
        navLabel,
        title,
      });
    },
  );

  it("单探针状态与凭据三态映射准确", () => {
    expect(providerProbeBadge({ status: "up" })).toEqual({ tone: "ok", label: "在线" });
    expect(providerProbeBadge({ status: "down" })).toEqual({ tone: "fail", label: "异常" });
    expect(providerProbeBadge({ status: "unconfigured" })).toEqual({
      tone: "warn",
      label: "未配凭据",
    });
    expect(providerProbeBadge({ status: "unknown" })).toEqual({ tone: "neutral", label: "待探" });

    expect(providerCredentialBadge({ apiKeyEnvVar: "", credentialSet: false })).toEqual({
      tone: "neutral",
      label: "无密钥",
    });
    expect(
      providerCredentialBadge({ apiKeyEnvVar: "AI_GATEWAY_KEY_A", credentialSet: true }),
    ).toEqual({ tone: "ok", label: "已配" });
    expect(
      providerCredentialBadge({ apiKeyEnvVar: "AI_GATEWAY_KEY_A", credentialSet: false }),
    ).toEqual({ tone: "warn", label: "未配" });
  });
});

describe("URL 预设与页签解析", () => {
  it("parseAiGatewayTab 合法值保留、非法值回落 providers", () => {
    expect(parseAiGatewayTab("providers")).toBe("providers");
    expect(parseAiGatewayTab("routes")).toBe("routes");
    expect(parseAiGatewayTab("apps")).toBe("apps");
    expect(parseAiGatewayTab("other")).toBe("providers");
    expect(parseAiGatewayTab(undefined)).toBe("providers");
  });

  it("gatewayAccessUrls 仅基于当前来源生成，不含服务器路径或 .jsonl", () => {
    const urls = gatewayAccessUrls("https://nexus.example.com/");
    expect(urls).toEqual({
      relayUrl: "https://nexus.example.com/api/v1/ai-gateway/relay",
      capabilitiesUrl: "https://nexus.example.com/api/v1/ai-gateway/capabilities",
    });
    expect(urls.relayUrl).not.toContain(".jsonl");
  });
});

describe("供应商表单差异与禁删原因", () => {
  it("parseModelsText 支持换行/逗号/空格并去重字典序排序", () => {
    expect(parseModelsText(" z-model, a-model \n a-model  m-model ")).toEqual([
      "a-model",
      "m-model",
      "z-model",
    ]);
    expect(formatModelsText(["a", "b"])).toBe("a\nb");
  });

  it("providerPatchOf 仅发出变更字段，无变化返回 undefined", () => {
    const current = sampleProvider();
    const draft = providerDraftOf(current);
    expect(providerPatchOf(current, draft)).toBeUndefined();
    expect(providerPatchOf(current, { ...draft, modelsText: "model-b, model-a" })).toBeUndefined();
    expect(
      providerPatchOf(current, {
        ...draft,
        name: "新名称",
        supportsStreamUsage: false,
        modelsText: "model-a\nmodel-c",
      }),
    ).toEqual({
      name: "新名称",
      supportsStreamUsage: false,
      models: ["model-a", "model-c"],
    });
  });

  it("providerDeleteBlockReason 区分默认、被引用与两者同时命中", () => {
    expect(
      providerDeleteBlockReason({
        isDefault: false,
        referencedCapabilities: [],
        referencedByCount: 0,
      }),
    ).toBeNull();
    expect(
      providerDeleteBlockReason({
        isDefault: true,
        referencedCapabilities: [],
        referencedByCount: 0,
      }),
    ).toContain("默认供应商");
    expect(
      providerDeleteBlockReason({
        isDefault: false,
        referencedCapabilities: ["text", "vision"],
        referencedByCount: 2,
      }),
    ).toContain("text、vision");
    const both = providerDeleteBlockReason({
      isDefault: true,
      referencedCapabilities: ["ocr"],
      referencedByCount: 1,
    });
    expect(both).toContain("默认供应商");
    expect(both).toContain("ocr");
  });
});

describe("路由表单与字段错误映射", () => {
  it("mergeRouteSlots 保持四个建议槽位在前并附带排序后的自定义能力", () => {
    const slots = mergeRouteSlots([sampleRoute({ capability: "rerank" })], ["audio", "text"]);
    expect(slots).toEqual(["text", "vision", "ocr", "embedding", "audio", "rerank"]);
  });

  it("effectiveProviderOf 显式指名优先，未指名回落默认供应商", () => {
    const p1 = sampleProvider({ id: "11111111-1111-4111-8111-111111111111", slug: "p1" });
    const p2 = sampleProvider({ id: "22222222-2222-4222-8222-222222222222", slug: "p2" });
    expect(effectiveProviderOf("", [p1, p2], p1.id)?.slug).toBe("p1");
    expect(effectiveProviderOf(p2.id, [p1, p2], p1.id)?.slug).toBe("p2");
    expect(effectiveProviderOf("", [p1, p2], null)).toBeUndefined();
  });

  it("parseRouteDraft 校验范围并产出干净的请求体", () => {
    const ok = parseRouteDraft(
      routeDraftOf(sampleRoute({ params: { temperature: 0.5, max_tokens: 512 } })),
    );
    expect(ok.errors).toEqual({});
    expect(ok.body).toEqual({
      model: "model-a",
      providerId: null,
      params: { temperature: 0.5, max_tokens: 512 },
      note: "通用文本",
    });

    const bad = parseRouteDraft({
      providerId: "",
      model: "  ",
      temperature: "3.5",
      top_p: "-0.1",
      max_tokens: "1.5",
      note: "x".repeat(121),
    });
    expect(bad.body).toBeUndefined();
    expect(bad.errors.model).toBeDefined();
    expect(bad.errors.temperature).toBeDefined();
    expect(bad.errors.top_p).toBeDefined();
    expect(bad.errors.max_tokens).toBeDefined();
    expect(bad.errors.note).toBeDefined();
  });

  it("mapFieldIssues 把识别路径归位到字段，未识别归入 rest", () => {
    const mapped = mapFieldIssues(
      [
        { path: "params.temperature", message: "温度越界" },
        { path: "model", message: "不在清单内" },
        { path: "unknown", message: "未知键" },
      ],
      { model: "model", "params.temperature": "temperature" },
      "兜底",
    );
    expect(mapped).toEqual({
      fields: { temperature: "温度越界", model: "不在清单内" },
      rest: ["未知键"],
    });
    expect(mapFieldIssues(undefined, { model: "model" }, "兜底")).toEqual({
      fields: {},
      rest: ["兜底"],
    });
  });
});

describe("用量矩阵与格式化", () => {
  it("buildUsageMatrix 构造按应用升序、按日期升序的矩阵及合计", () => {
    const summary: AiGatewayUsageSummary = {
      since: "2026-12-01",
      until: "2026-12-07",
      days: 7,
      summary: {
        totalCalls: 5,
        errorCalls: 1,
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        uncountedStreamCalls: 1,
      },
      byAppDay: [
        {
          appSlug: "beta",
          day: "2026-12-07",
          calls: 2,
          errorCalls: 0,
          promptTokens: 40,
          completionTokens: 20,
          totalTokens: 60,
        },
        {
          appSlug: "alpha",
          day: "2026-12-06",
          calls: 1,
          errorCalls: 1,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        },
        {
          appSlug: "alpha",
          day: "2026-12-07",
          calls: 2,
          errorCalls: 0,
          promptTokens: 60,
          completionTokens: 30,
          totalTokens: 90,
        },
      ],
    };
    const matrix = buildUsageMatrix(summary);
    expect(matrix.days).toEqual(["2026-12-06", "2026-12-07"]);
    expect(matrix.rows.map((r) => r.appSlug)).toEqual(["alpha", "beta"]);
    expect(matrix.rows[0]?.totalCalls).toBe(3);
    expect(matrix.rows[0]?.totalTokens).toBe(90);
    expect(matrix.rows[1]?.cells["2026-12-06"]).toBeUndefined();
    expect(matrix.rows[1]?.cells["2026-12-07"]?.totalTokens).toBe(60);
  });

  it("formatTokenCount / recordStatusTone / usageSourceLabel 准确", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(1234567)).toBe("1,234,567");
    expect(recordStatusTone(200)).toBe("ok");
    expect(recordStatusTone(429)).toBe("warn");
    expect(recordStatusTone(502)).toBe("fail");
    expect(recordStatusTone(499)).toBe("fail");
    expect(usageSourceLabel("upstream_body")).toBe("非流式");
    expect(usageSourceLabel("upstream_stream")).toBe("流式");
    expect(usageSourceLabel("unavailable")).toBe("上游未回报");
  });
});
