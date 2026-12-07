import { eventName, moduleName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  BATCH_BLOCKED,
  BATCH_DISPATCH_EVENT_NAMES,
  BATCH_SUBMITTED,
  parseEventPayload,
} from "./events.ts";
import { BATCH_DISPATCH_SOURCE } from "./schemas.ts";

const BATCH_ID = "30000000-0000-4000-8000-000000000001";
const ACTOR_ID = "40000000-0000-4000-8000-000000000001";

describe("批量派单事件名与严格 payload（BD-10）", () => {
  it("模块来源与 2 个事件名均通过平台契约正则", () => {
    expect(moduleName.safeParse(BATCH_DISPATCH_SOURCE).success).toBe(true);
    expect(BATCH_DISPATCH_EVENT_NAMES).toEqual([
      "batch-dispatch.batch.submitted",
      "batch-dispatch.batch.blocked",
    ]);
    for (const name of BATCH_DISPATCH_EVENT_NAMES) {
      expect(eventName.safeParse(name).success, name).toBe(true);
    }
  });

  it("BATCH_SUBMITTED 接受 11 个合规键，拒绝含 text/path/secret 等多余键", () => {
    const valid = {
      batchId: BATCH_ID,
      actorId: ACTOR_ID,
      priority: "low",
      dedupeKey: "chore-01",
      requestedCount: 3,
      createdCount: 1,
      deduplicatedCount: 1,
      blockedCount: 0,
      notFoundCount: 1,
      failedCount: 0,
      inspectionRedacted: true,
    };
    expect(parseEventPayload(BATCH_SUBMITTED, valid)).toEqual(valid);

    for (const extra of [
      { text: "任务正文严禁进事件" },
      { path: "/srv/data" },
      { secret: "token" },
    ]) {
      expect(() => parseEventPayload(BATCH_SUBMITTED, { ...valid, ...extra })).toThrow();
    }
    expect(() => parseEventPayload(BATCH_SUBMITTED, { ...valid, requestedCount: 0 })).toThrow();
  });

  it("BATCH_BLOCKED 接受 5 个合规键，拒绝含 text 或非法 hits", () => {
    const valid = {
      batchId: BATCH_ID,
      actorId: ACTOR_ID,
      priority: "normal",
      requestedCount: 2,
      hits: [{ type: "credential_exfil", count: 1 }],
    };
    expect(parseEventPayload(BATCH_BLOCKED, valid)).toEqual(valid);

    expect(() => parseEventPayload(BATCH_BLOCKED, { ...valid, text: "敏感正文" })).toThrow();
    expect(() =>
      parseEventPayload(BATCH_BLOCKED, {
        ...valid,
        hits: [{ type: "credential_exfil", count: 0 }],
      }),
    ).toThrow();
    expect(() =>
      parseEventPayload(BATCH_BLOCKED, {
        ...valid,
        hits: [{ type: "credential_exfil", count: 1, raw: "leak" }],
      }),
    ).toThrow();
  });
});
