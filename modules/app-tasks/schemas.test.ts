import { describe, expect, it } from "vitest";
import {
  TOKEN_NAME_MAX_CODEPOINTS,
  appTaskReceiptSchema,
  codepointLength,
  createAppTaskTokenRequest,
  submitAppTaskRequest,
  tokenNameSchema,
  updateAppTaskTokenRequest,
} from "./schemas.ts";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const TASK_ID = "20000000-0000-4000-8000-000000000002";

describe("令牌名称校验与码点边界（AT-02、AT-05）", () => {
  it("接受去空白后 1..64 码点的正常中英文与 emoji 名称", () => {
    const valid = [
      "prod-webhook",
      "  审批系统投递  ",
      "a".repeat(TOKEN_NAME_MAX_CODEPOINTS),
      "🚀".repeat(TOKEN_NAME_MAX_CODEPOINTS),
    ];
    expect(codepointLength("🚀".repeat(4))).toBe(4);
    for (const name of valid) {
      expect(tokenNameSchema.safeParse(name).success, name).toBe(true);
    }
  });

  it("拒绝空白、超 64 码点及任意控制字符（含 \\u0000）", () => {
    const invalid = [
      "",
      "   ",
      "a".repeat(TOKEN_NAME_MAX_CODEPOINTS + 1),
      "🚀".repeat(TOKEN_NAME_MAX_CODEPOINTS + 1),
      "bad\u0000nul",
      "bad\u0001soh",
      "bad\nline",
      "bad\rcr",
      "bad\ttab",
      "bad\u007fdel",
    ];
    for (const name of invalid) {
      expect(tokenNameSchema.safeParse(name).success, JSON.stringify(name)).toBe(false);
    }
  });
});

describe("管理面与投递面严格对象校验（AT-02、AT-13）", () => {
  it("createAppTaskTokenRequest 拒绝未知键、越界限频与非法 UUID，允许 null 不限", () => {
    expect(
      createAppTaskTokenRequest.safeParse({
        projectId: PROJECT_ID,
        name: "demo",
        rateLimitPerMinute: null,
        dailyLimit: null,
      }).success,
    ).toBe(true);

    const badBodies: unknown[] = [
      { projectId: "not-uuid", name: "demo" },
      { projectId: PROJECT_ID, name: "demo", secret: "nx_task_injected" },
      { projectId: PROJECT_ID, name: "demo", tokenHash: "a".repeat(64) },
      { projectId: PROJECT_ID, name: "demo", apiKey: "sk-1" },
      { projectId: PROJECT_ID, name: "demo", password: "123" },
      { projectId: PROJECT_ID, name: "demo", rateLimitPerMinute: 0 },
      { projectId: PROJECT_ID, name: "demo", rateLimitPerMinute: 1001 },
      { projectId: PROJECT_ID, name: "demo", rateLimitPerMinute: 1.5 },
      { projectId: PROJECT_ID, name: "demo", dailyLimit: 0 },
      { projectId: PROJECT_ID, name: "demo", dailyLimit: 10_001 },
    ];
    for (const body of badBodies) {
      expect(createAppTaskTokenRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("updateAppTaskTokenRequest 至少要求一个可改键且禁止携带 projectId", () => {
    expect(updateAppTaskTokenRequest.safeParse({}).success).toBe(false);
    expect(updateAppTaskTokenRequest.safeParse({ projectId: PROJECT_ID, name: "x" }).success).toBe(
      false,
    );
    expect(updateAppTaskTokenRequest.safeParse({ rateLimitPerMinute: null }).success).toBe(true);
    expect(updateAppTaskTokenRequest.safeParse({ dailyLimit: null }).success).toBe(true);
    expect(updateAppTaskTokenRequest.safeParse({ name: "renamed" }).success).toBe(true);
  });

  it("submitAppTaskRequest 复用队列校验，拒绝表外键与 \\u0000", () => {
    expect(submitAppTaskRequest.safeParse({ text: "修复订单回调超时" }).success).toBe(true);
    const badBodies: unknown[] = [
      { text: "   " },
      { text: "含空字符\u0000正文" },
      { text: "正常", dedupeKey: "key\u0000bad" },
      { text: "正常", projectId: PROJECT_ID },
      { text: "正常", source: "api" },
      { text: "正常", createdById: PROJECT_ID },
      { text: "正常", status: "queued" },
      { text: "正常", tokenId: PROJECT_ID },
    ];
    for (const body of badBodies) {
      expect(submitAppTaskRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("appTaskReceiptSchema 严格恰好 6 键，拒绝 text/createdById/sandboxId", () => {
    const receipt = {
      id: TASK_ID,
      projectId: PROJECT_ID,
      status: "queued",
      priority: "low",
      dedupeKey: "order-42",
      createdAt: "2026-12-07T08:00:00.000Z",
    };
    expect(appTaskReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(appTaskReceiptSchema.safeParse({ ...receipt, text: "leak" }).success).toBe(false);
    expect(appTaskReceiptSchema.safeParse({ ...receipt, createdById: PROJECT_ID }).success).toBe(
      false,
    );
    expect(appTaskReceiptSchema.safeParse({ ...receipt, sandboxId: "sb-1" }).success).toBe(false);
  });
});
