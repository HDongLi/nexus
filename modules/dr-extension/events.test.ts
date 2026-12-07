import { eventName, moduleName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  DR_EVENT_TYPES,
  DR_EXTENSION_EVENT_SOURCE,
  DR_RUN_FAILED,
  DR_RUN_INTERRUPTED,
  DR_RUN_PARTIAL,
  DR_RUN_STARTED,
  DR_RUN_SUCCEEDED,
  parseEventPayload,
} from "./events.ts";

describe("异地容灾五类审计事件与严格 payload 校验（规格 DR-04、DR-18）", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const actorId = "22222222-2222-4222-8222-222222222222";

  it("source 与 5 个事件名均通过 @nexus/contracts 信封正则", () => {
    expect(moduleName.safeParse(DR_EXTENSION_EVENT_SOURCE).success).toBe(true);
    expect(DR_EVENT_TYPES).toHaveLength(5);
    for (const name of DR_EVENT_TYPES) {
      expect(eventName.safeParse(name).success, name).toBe(true);
    }
  });

  it("5 类合法 payload 通过校验，携带额外键或非 manual 触发均被拒", () => {
    const validCases: Array<[(typeof DR_EVENT_TYPES)[number], Record<string, unknown>]> = [
      [
        DR_RUN_STARTED,
        { runId, trigger: "manual", provider: "cos", force: false, projectId: null, actorId },
      ],
      [
        DR_RUN_SUCCEEDED,
        {
          runId,
          trigger: "manual",
          provider: "cos",
          succeededCount: 2,
          skippedCount: 1,
          totalBytes: 12288,
          uploadedBytes: 8192,
        },
      ],
      [
        DR_RUN_PARTIAL,
        {
          runId,
          trigger: "manual",
          provider: "cos",
          succeededCount: 1,
          failedCount: 1,
          skippedCount: 0,
          totalBytes: 8192,
          uploadedBytes: 4096,
        },
      ],
      [
        DR_RUN_FAILED,
        { runId, trigger: "manual", provider: "cos", failedCount: 2, skippedCount: 0 },
      ],
      [DR_RUN_INTERRUPTED, { runId, trigger: "manual", provider: "cos" }],
    ];

    for (const [type, payload] of validCases) {
      expect(parseEventPayload(type, payload)).toEqual(payload);
      expect(() =>
        parseEventPayload(type, { ...payload, secretKey: "leaked", endpoint: "http://10.0.0.1" }),
      ).toThrow();
      expect(() => parseEventPayload(type, { ...payload, trigger: "scheduled" })).toThrow();
    }
  });
});
