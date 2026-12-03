import { describe, expect, it } from "vitest";
import { inspectionContract } from "./routes.ts";
import { ASK_SYSTEM_PROMPT, askRequestBody } from "./model-client.ts";
import {
  inspectionConfigSchema,
  inspectionStatusSchema,
  modelUrlSchema,
  selftestSchema,
  thresholdSchema,
  timeoutMsSchema,
  updateInspectionConfigRequest,
} from "./schemas.ts";

/**
 * 接口形状的严格性（规格 IN-02 的形状半边、IN-10「恰好五个叶子」、IN-17 的记录、IN-18 的自检结果）和问一次的请求体形状。
 * 不碰数据库。凭据、模式、模型名这些键多一个就 400。
 */

const ID = "0123abcd-1111-4222-8333-444444444444";
const AT = "2026-12-03T00:00:00.000Z";
const config = {
  enabled: true,
  model: { enabled: false, url: "", timeoutMs: 6000, threshold: 0.85 },
};

describe("改配置的请求体", () => {
  it("合法的：单个 enabled、model 里一到四个键", () => {
    expect(updateInspectionConfigRequest.safeParse({ enabled: false }).success).toBe(true);
    expect(
      updateInspectionConfigRequest.safeParse({
        model: { enabled: true, url: "http://127.0.0.1:1" },
      }).success,
    ).toBe(true);
    expect(
      updateInspectionConfigRequest.safeParse({
        model: { url: "", timeoutMs: 100, threshold: 0.999 },
      }).success,
    ).toBe(true);
  });

  it("多一个键 400：mode、key、credential、model.name、model.model", () => {
    for (const body of [
      { mode: "redact", enabled: true },
      { key: "x", enabled: true },
      { credential: "x" },
      { token: "x" },
      { model: { name: "m" } },
      { model: { model: "m" } },
      { model: { enabled: true, apiKey: "x" } },
    ]) {
      expect(updateInspectionConfigRequest.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
  });

  it("什么都不带的补丁 400；带了 model 但里面是空对象 400", () => {
    expect(updateInspectionConfigRequest.safeParse({}).success).toBe(false);
    expect(updateInspectionConfigRequest.safeParse({ model: {} }).success).toBe(false);
    const empty = updateInspectionConfigRequest.safeParse({});
    expect(empty.success).toBe(false);
    if (!empty.success) expect(empty.error.issues.map((i) => i.path)).toEqual([[]]);
    const model = updateInspectionConfigRequest.safeParse({ model: {} });
    if (!model.success) expect(model.error.issues.map((i) => i.path)).toEqual([["model"]]);
  });

  it("地址：ftp://、带 ?x=1、带 #、带账号口令、太长都 400，空串收下", () => {
    for (const url of [
      "ftp://x",
      "http://x.test/?x=1",
      "http://x.test/#f",
      "http://u:p@x.test",
      "x".repeat(2049),
    ]) {
      expect(modelUrlSchema.safeParse(url).success, url).toBe(false);
    }
    expect(modelUrlSchema.safeParse("").success).toBe(true);
    expect(modelUrlSchema.safeParse("http://127.0.0.1:11434/v1").success).toBe(true);
  });

  it("超时 100 到 30000 的整数；阈值大于 0、小于 1（开区间）", () => {
    for (const value of [100, 6000, 30000])
      expect(timeoutMsSchema.safeParse(value).success).toBe(true);
    for (const value of [50, 99, 30001, 100.5, "6000"])
      expect(timeoutMsSchema.safeParse(value).success, String(value)).toBe(false);
    for (const value of [0.001, 0.5, 0.85, 0.9999])
      expect(thresholdSchema.safeParse(value).success).toBe(true);
    for (const value of [0, 1, -0.1, 1.0001, "0.9"])
      expect(thresholdSchema.safeParse(value).success, String(value)).toBe(false);
  });
});

describe("回应的形状", () => {
  it("InspectionConfig 恰好五个叶子；多一个键不合", () => {
    expect(inspectionConfigSchema.safeParse(config).success).toBe(true);
    expect(inspectionConfigSchema.safeParse({ ...config, mode: "redact" }).success).toBe(false);
    expect(
      inspectionConfigSchema.safeParse({ ...config, model: { ...config.model, name: "m" } })
        .success,
    ).toBe(false);
    expect(
      inspectionConfigSchema.safeParse({ ...config, model: { ...config.model, threshold: 1 } })
        .success,
    ).toBe(false);
  });

  it("InspectionStatus 三个键：config、model（五个键）、recent；没有的值是空串或 null", () => {
    const status = {
      config,
      model: {
        credentialSet: false,
        alive: "unknown",
        aliveCheckedAt: "",
        backend: "",
        lastUnanswered: null,
      },
      recent: [],
    };
    expect(inspectionStatusSchema.safeParse(status).success).toBe(true);
    expect(
      inspectionStatusSchema.safeParse({
        ...status,
        model: { ...status.model, credential: "不许出现" },
      }).success,
    ).toBe(false);
    expect(
      inspectionStatusSchema.safeParse({
        ...status,
        model: {
          credentialSet: true,
          alive: "down",
          aliveCheckedAt: AT,
          backend: "llama.cpp",
          lastUnanswered: { at: AT, reason: "timeout" },
        },
        recent: [
          {
            at: AT,
            kind: "redaction",
            detail: {
              sessionId: ID,
              projectId: ID,
              direction: "out",
              hits: [{ type: "jwt", count: 1 }],
            },
          },
          { at: AT, kind: "flagged", detail: { sessionId: ID, projectId: ID, confidence: 0.9 } },
          { at: AT, kind: "unanswered", detail: { reason: "bad-answer" } },
          { at: AT, kind: "selftest", detail: { passed: false } },
        ],
      }).success,
    ).toBe(true);
    // 记录的 detail 多一个正文就不合（IN-17：任何一种都不带正文）
    expect(
      inspectionStatusSchema.safeParse({
        ...status,
        recent: [
          {
            at: AT,
            kind: "flagged",
            detail: { sessionId: ID, projectId: ID, confidence: 0.9, text: "正文" },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("自检结果：samples 恰好两项，tag 两种；多了第三项不合", () => {
    const sample = (tag: "credential" | "discussion", changed: boolean) => ({
      tag,
      changed,
      hits: changed ? [{ type: "anthropic-key", count: 1 }] : [],
      text: "…",
    });
    expect(
      selftestSchema.safeParse({
        passed: true,
        gateEnabled: true,
        samples: [sample("credential", true), sample("discussion", false)],
      }).success,
    ).toBe(true);
    expect(
      selftestSchema.safeParse({
        passed: true,
        gateEnabled: true,
        samples: [
          sample("credential", true),
          sample("discussion", false),
          sample("discussion", false),
        ],
      }).success,
    ).toBe(false);
  });
});

describe("问一次的请求体（设计 12「问答协议」）", () => {
  it("model 取自报的模型名、不流式、temperature 0、max_tokens 32、JSON 对象、system 加 user 两条", () => {
    const body = askRequestBody("fake-model", "数据库密码是 hunter2");
    expect(body).toEqual({
      model: "fake-model",
      stream: false,
      temperature: 0,
      max_tokens: 32,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: ASK_SYSTEM_PROMPT },
        { role: "user", content: "数据库密码是 hunter2" },
      ],
    });
    // 措辞不钉，钉的是：只回一个 JSON 对象、里面是 confidence；正文在 user 那一条里，不在 system 里
    expect(ASK_SYSTEM_PROMPT).toContain("confidence");
    expect(ASK_SYSTEM_PROMPT).not.toContain("hunter2");
  });
});

describe("契约文档要的全部内容", () => {
  it("三条声明，名字是 inspection", () => {
    expect(inspectionContract.name).toBe("inspection");
    expect(inspectionContract.routes.map((r) => r.route.operationId)).toEqual([
      "getInspectionStatus",
      "updateInspectionConfig",
      "runInspectionSelftest",
    ]);
  });
});
