import { eventName, moduleName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  APP_TASKS_EVENT_NAMES,
  TASK_SUBMITTED,
  TOKEN_CREATED,
  TOKEN_REVOKED,
  TOKEN_ROTATED,
  TOKEN_UPDATED,
  parseEventPayload,
} from "./events.ts";

const TOKEN_ID = "10000000-0000-4000-8000-000000000001";
const PROJECT_ID = "20000000-0000-4000-8000-000000000002";
const ACTOR_ID = "30000000-0000-4000-8000-000000000003";
const TASK_ID = "40000000-0000-4000-8000-000000000004";

describe("5 类 EventLog 事件名与严格 payload 校验（AT-17）", () => {
  it("source 与全部 5 个事件名均通过平台契约正则", () => {
    expect(moduleName.safeParse("app-tasks").success).toBe(true);
    expect(APP_TASKS_EVENT_NAMES).toHaveLength(5);
    for (const name of APP_TASKS_EVENT_NAMES) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.startsWith("app-tasks."), name).toBe(true);
    }
  });

  it("5 类合法 payload 全部通过 parseEventPayload", () => {
    expect(
      parseEventPayload(TOKEN_CREATED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        name: "erp-hook",
        tokenPrefix: "nx_task_abcdef",
        rateLimitPerMinute: 10,
        dailyLimit: 100,
        actorId: ACTOR_ID,
      }),
    ).toBeDefined();

    expect(
      parseEventPayload(TOKEN_UPDATED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        changes: {
          name: { from: "erp-hook", to: "erp-hook-2" },
          dailyLimit: { from: 100, to: null },
        },
      }),
    ).toBeDefined();

    expect(
      parseEventPayload(TOKEN_ROTATED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        tokenPrefix: "nx_task_123456",
        actorId: ACTOR_ID,
      }),
    ).toBeDefined();

    expect(
      parseEventPayload(TOKEN_REVOKED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        name: "erp-hook-2",
        tokenPrefix: "nx_task_123456",
        actorId: ACTOR_ID,
      }),
    ).toBeDefined();

    expect(
      parseEventPayload(TASK_SUBMITTED, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        tokenId: TOKEN_ID,
        priority: "low",
        dedupeKey: "req-1",
        inspectionRedacted: false,
      }),
    ).toBeDefined();
  });

  it("严格 Schema 拒绝额外敏感键与空 changes", () => {
    expect(() =>
      parseEventPayload(TOKEN_CREATED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        name: "erp-hook",
        tokenPrefix: "nx_task_abcdef",
        rateLimitPerMinute: 10,
        dailyLimit: 100,
        actorId: ACTOR_ID,
        secret: "nx_task_must_not_leak",
      }),
    ).toThrow();

    expect(() =>
      parseEventPayload(TOKEN_ROTATED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        tokenPrefix: "nx_task_123456",
        actorId: ACTOR_ID,
        tokenHash: "a".repeat(64),
      }),
    ).toThrow();

    expect(() =>
      parseEventPayload(TOKEN_UPDATED, {
        tokenId: TOKEN_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        changes: {},
      }),
    ).toThrow();

    expect(() =>
      parseEventPayload(TASK_SUBMITTED, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        tokenId: TOKEN_ID,
        priority: "low",
        dedupeKey: "",
        inspectionRedacted: false,
        text: "secret task text must not enter event payload",
      }),
    ).toThrow();
  });
});
