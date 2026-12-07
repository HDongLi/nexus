import { describe, expect, it } from "vitest";
import { relayBodySchema } from "./schemas-relay.ts";
import {
  createAppRequest,
  createProviderRequest,
  updateAppRequest,
  updateConfigRequest,
  updateProviderRequest,
  upsertRouteRequest,
  usageQuery,
} from "./schemas.ts";

describe("管理面严格入参校验（GW-02、GW-10、GW-11、GW-19、GW-28、GW-49）", () => {
  it("所有管理面写请求拒收 apiKey/api_key/key/secret/token/password 未知键与控制字符", () => {
    for (const badKey of ["apiKey", "api_key", "key", "secret", "token", "password"]) {
      expect(
        createProviderRequest.safeParse({
          slug: "p1",
          name: "主上游",
          baseUrl: "https://api.example.com/v1",
          [badKey]: "forbidden",
        }).success,
        badKey,
      ).toBe(false);
      expect(updateConfigRequest.safeParse({ enabled: true, [badKey]: "x" }).success, badKey).toBe(
        false,
      );
      expect(upsertRouteRequest.safeParse({ model: "m1", [badKey]: "x" }).success, badKey).toBe(
        false,
      );
      expect(createAppRequest.safeParse({ appSlug: "demo", [badKey]: "x" }).success, badKey).toBe(
        false,
      );
    }

    expect(
      createProviderRequest.safeParse({
        slug: "p1",
        name: "bad\u0000name",
        baseUrl: "https://api.example.com/v1",
      }).success,
    ).toBe(false);
    expect(upsertRouteRequest.safeParse({ model: "m1", note: "line1\nline2" }).success).toBe(false);
  });

  it("空 patch 被拒；路由 params 与日配额区间严格限制", () => {
    expect(updateConfigRequest.safeParse({}).success).toBe(false);
    expect(updateProviderRequest.safeParse({}).success).toBe(false);
    expect(updateAppRequest.safeParse({}).success).toBe(false);

    expect(
      upsertRouteRequest.safeParse({ model: "m1", params: { temperature: 2.1 } }).success,
    ).toBe(false);
    expect(upsertRouteRequest.safeParse({ model: "m1", params: { top_p: 1.5 } }).success).toBe(
      false,
    );
    expect(upsertRouteRequest.safeParse({ model: "m1", params: { max_tokens: 0 } }).success).toBe(
      false,
    );
    expect(upsertRouteRequest.safeParse({ model: "m1", params: { max_tokens: 1.5 } }).success).toBe(
      false,
    );
    expect(
      upsertRouteRequest.safeParse({
        model: "m1",
        params: { temperature: 0, top_p: 1, max_tokens: 100 },
      }).success,
    ).toBe(true);

    expect(updateAppRequest.safeParse({ quotaDaily: 0 }).success).toBe(false);
    expect(updateAppRequest.safeParse({ quotaDaily: -10 }).success).toBe(false);
    expect(updateAppRequest.safeParse({ quotaDaily: null }).success).toBe(true);
    expect(updateAppRequest.safeParse({ quotaDaily: 5000 }).success).toBe(true);
  });

  it("usageQuery 禁止混传 days 与 from/to，且要求 from/to 成对提供", () => {
    expect(usageQuery.safeParse({ days: "7" }).success).toBe(true);
    expect(usageQuery.safeParse({ days: "91" }).success).toBe(false);
    expect(usageQuery.safeParse({ days: "7", from: "2026-12-01", to: "2026-12-06" }).success).toBe(
      false,
    );
    expect(usageQuery.safeParse({ from: "2026-12-01" }).success).toBe(false);
    expect(usageQuery.safeParse({ from: "2026-12-01", to: "2026-12-06" }).success).toBe(true);
  });

  it("relayBodySchema 保留任意 OpenAI 扩展字段（GW-35）", () => {
    const parsed = relayBodySchema.parse({
      model: "text",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function" }],
      response_format: { type: "json_object" },
    });
    expect(parsed.tools).toEqual([{ type: "function" }]);
    expect(parsed.response_format).toEqual({ type: "json_object" });
  });
});
