import { eventName, moduleName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  INSTANCE_FAILED,
  INSTANCE_STARTED,
  INSTANCE_STARTING,
  INSTANCE_STOPPED,
  PREVIEW_RELAY_SOURCE,
  parseEventPayload,
} from "./events.ts";

const PID = "10000000-0000-4000-8000-000000000001";
const AID = "20000000-0000-4000-8000-000000000002";
const COMMIT = "b".repeat(40);

describe("审计事件名与严格载荷（PR-17）", () => {
  it("source 与 4 个事件名全部通过 @nexus/contracts 正则", () => {
    expect(moduleName.safeParse(PREVIEW_RELAY_SOURCE).success).toBe(true);
    for (const type of [INSTANCE_STARTING, INSTANCE_STARTED, INSTANCE_STOPPED, INSTANCE_FAILED]) {
      expect(eventName.safeParse(type).success, type).toBe(true);
    }
  });

  it("4 类载荷严格接受合法形状并拒绝 port/pid/path 等多余键", () => {
    expect(
      parseEventPayload(INSTANCE_STARTING, {
        projectId: PID,
        slug: "demo",
        targetKind: "branch",
        sandboxId: null,
        targetRef: "main",
        commit: COMMIT,
        actorId: AID,
        cause: "start",
      }),
    ).toMatchObject({ projectId: PID, cause: "start" });

    expect(
      parseEventPayload(INSTANCE_STARTED, {
        projectId: PID,
        slug: "demo",
        targetKind: "branch",
        sandboxId: null,
        commit: COMMIT,
        durationMs: 1200,
        actorId: AID,
      }),
    ).toMatchObject({ durationMs: 1200 });

    expect(
      parseEventPayload(INSTANCE_STOPPED, {
        projectId: PID,
        slug: "demo",
        reason: "idle_timeout",
      }),
    ).toEqual({ projectId: PID, slug: "demo", reason: "idle_timeout" });

    expect(
      parseEventPayload(INSTANCE_FAILED, {
        projectId: PID,
        slug: "demo",
        phase: "building",
        reason: "预览构建失败，请查看预览日志",
        actorId: AID,
      }),
    ).toMatchObject({ phase: "building" });

    // 禁止出现 port/pid/path/root 等额外字段（PR-04、PR-17）
    expect(() =>
      parseEventPayload(INSTANCE_STARTED, {
        projectId: PID,
        slug: "demo",
        targetKind: "branch",
        sandboxId: null,
        commit: COMMIT,
        durationMs: 10,
        actorId: AID,
        port: 19100,
      }),
    ).toThrow();
    expect(() =>
      parseEventPayload(INSTANCE_STOPPED, {
        projectId: PID,
        slug: "demo",
        reason: "",
      }),
    ).toThrow();
  });
});
