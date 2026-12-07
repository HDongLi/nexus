import { describe, expect, it } from "vitest";
import {
  PREVIEW_LOG_MAX_BYTES,
  previewInstanceSchema,
  previewLogQuery,
  previewStartRequest,
} from "./schemas.ts";
import { DEFAULT_TUNING, defaultStoppedInstance, toPreviewInstance } from "./shared.ts";

const PID = "10000000-0000-4000-8000-000000000001";
const AID = "20000000-0000-4000-8000-000000000002";

describe("契约 Schema 严格校验与视图投影（PR-02、PR-04）", () => {
  it("previewInstanceSchema 恰好 19 键且不含 port/pid/path/root/command/env", () => {
    const view = defaultStoppedInstance(PID, "demo");
    const parsed = previewInstanceSchema.parse(view);
    const keys = Object.keys(parsed);
    expect(keys).toHaveLength(19);
    for (const forbidden of ["port", "pid", "path", "root", "command", "env"]) {
      expect(keys).not.toContain(forbidden);
    }
    expect(parsed.entryPath).toBe("");
    expect(parsed.updatedAt).toBeNull();
  });

  it("running 状态视图正确计算 entryPath、stale 与 idleExpiresAt", () => {
    const t0 = new Date("2026-12-07T10:00:00.000Z");
    const live = new Date("2026-12-07T10:05:00.000Z");
    const view = toPreviewInstance(
      {
        projectId: PID,
        status: "running",
        phase: "healthy",
        targetKind: "branch",
        sandboxId: null,
        targetRef: "main",
        runningCommit: "a".repeat(40),
        latestCommit: "b".repeat(40),
        port: 19111,
        startedById: AID,
        startedAt: t0,
        stoppedAt: null,
        lastActiveAt: t0,
        failureReason: "",
        stopReason: "",
        updatedAt: t0,
      },
      "demo",
      DEFAULT_TUNING.idleTimeoutMs,
      live,
    );
    expect(previewInstanceSchema.parse(view)).toEqual(view);
    expect(view.entryPath).toBe("/preview/demo/");
    expect(view.stale).toBe(true);
    expect(view.lastActiveAt).toBe(live.toISOString());
    expect(view.idleExpiresAt).toBe(
      new Date(live.getTime() + DEFAULT_TUNING.idleTimeoutMs).toISOString(),
    );
    expect("port" in view).toBe(false);
  });

  it("previewStartRequest 与 previewLogQuery 严格拦截未知键、非法 UUID 与越界值", () => {
    expect(previewStartRequest.safeParse({}).success).toBe(true);
    expect(previewStartRequest.safeParse({ sandboxId: PID }).success).toBe(true);
    expect(previewStartRequest.safeParse({ sandboxId: "not-uuid" }).success).toBe(false);
    for (const extra of ["port", "host", "command", "env", "url"]) {
      expect(previewStartRequest.safeParse({ [extra]: "x" }).success, extra).toBe(false);
    }

    expect(previewLogQuery.safeParse({}).success).toBe(true);
    expect(previewLogQuery.safeParse({ tailBytes: "1" }).success).toBe(true);
    expect(previewLogQuery.safeParse({ tailBytes: String(PREVIEW_LOG_MAX_BYTES) }).success).toBe(
      true,
    );
    for (const bad of ["0", "-1", String(PREVIEW_LOG_MAX_BYTES + 1), "1.5", "abc", ""]) {
      expect(previewLogQuery.safeParse({ tailBytes: bad }).success, bad).toBe(false);
    }
    expect(previewLogQuery.safeParse({ extra: "1" }).success).toBe(false);
  });
});
