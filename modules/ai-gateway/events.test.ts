import { eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  AI_GATEWAY_EVENT_NAMES,
  APP_CREATED,
  APP_REVOKED,
  APP_TOKEN_ROTATED,
  APP_UPDATED,
  CONFIG_UPDATED,
  HEALTH_CHANGED,
  PROVIDER_CREATED,
  PROVIDER_DELETED,
  PROVIDER_UPDATED,
  RELAY_COMPLETED,
  ROUTE_DELETED,
  ROUTE_UPSERTED,
  parseEventPayload,
} from "./events.ts";

const ACTOR = "10000000-0000-4000-8000-000000000001";
const PID = "20000000-0000-4000-8000-000000000002";

const VALID_SAMPLES: Record<(typeof AI_GATEWAY_EVENT_NAMES)[number], Record<string, unknown>> = {
  [CONFIG_UPDATED]: { actorId: ACTOR, changes: { enabled: { from: false, to: true } } },
  [PROVIDER_CREATED]: {
    actorId: ACTOR,
    slug: "main",
    name: "主上游",
    baseUrl: "https://api.example.com/v1",
    apiKeyEnvVar: "AI_GATEWAY_KEY_MAIN",
    supportsStreamUsage: true,
    modelCount: 2,
  },
  [PROVIDER_UPDATED]: { actorId: ACTOR, slug: "main", changes: { name: { from: "A", to: "B" } } },
  [PROVIDER_DELETED]: { actorId: ACTOR, slug: "main" },
  [ROUTE_UPSERTED]: { actorId: ACTOR, created: true, model: "m1", providerId: PID, params: {} },
  [ROUTE_DELETED]: { actorId: ACTOR, capability: "text" },
  [APP_CREATED]: { actorId: ACTOR, appSlug: "demo", tokenPrefix: "nx_gw_123456", quotaDaily: null },
  [APP_UPDATED]: {
    actorId: ACTOR,
    appSlug: "demo",
    changes: { quotaDaily: { from: null, to: 1000 } },
  },
  [APP_TOKEN_ROTATED]: { actorId: ACTOR, appSlug: "demo", tokenPrefix: "nx_gw_abcdef" },
  [APP_REVOKED]: { actorId: ACTOR, appSlug: "demo" },
  [RELAY_COMPLETED]: {
    recordId: 1,
    path: "/chat/completions",
    capability: "text",
    model: "m1",
    providerSlug: "main",
    stream: true,
    status: 200,
    latencyMs: 120,
    promptTokens: 10,
    completionTokens: 20,
    totalTokens: 30,
    usageSource: "upstream_stream",
    note: "",
  },
  [HEALTH_CHANGED]: { from: "healthy", to: "down", okProviders: 0, totalProviders: 1 },
};

describe("AI 网关 12 类事件命名与严格载荷（GW-47、GW-48）", () => {
  it("12 个事件名全部通过 @nexus/contracts 的 eventName 校验", () => {
    expect(AI_GATEWAY_EVENT_NAMES).toHaveLength(12);
    for (const name of AI_GATEWAY_EVENT_NAMES) {
      expect(eventName.safeParse(name).success, name).toBe(true);
    }
  });

  it("每类事件合法样本通过，注入 apiKey/token/messages/secret 等额外键立刻拦截", () => {
    for (const name of AI_GATEWAY_EVENT_NAMES) {
      const sample = VALID_SAMPLES[name];
      expect(() => parseEventPayload(name, sample), name).not.toThrow();
      for (const secretKey of ["apiKey", "token", "secret", "messages", "prompt"]) {
        expect(
          () => parseEventPayload(name, { ...sample, [secretKey]: "leak" }),
          `${name}.${secretKey}`,
        ).toThrow();
      }
    }
  });
});
