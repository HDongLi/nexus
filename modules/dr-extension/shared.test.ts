import type { BackupArtifactShape } from "@nexus/backup";
import { describe, expect, it } from "vitest";
import { classifyDrRunStatus, filterEligibleArtifacts, isDrStale } from "./shared.ts";

const SHA = "a".repeat(64);
const BASE_ARTIFACT: BackupArtifactShape = {
  id: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  bindingId: "33333333-3333-4333-8333-333333333333",
  projectId: "44444444-4444-4444-8444-444444444444",
  serverId: "55555555-5555-4555-8555-555555555555",
  targetKind: "db",
  declaredPath: "data/app.db",
  fileName: "data-app.db.20261207.gz",
  sizeBytes: 4096,
  sha256: SHA,
  status: "retained",
  createdAt: "2026-12-07T04:33:00.000Z",
  prunedAt: "",
};

describe("平台本机 registry 快照排除铁律与状态纯函数（规格 DR-05、DR-13）", () => {
  it("filterEligibleArtifacts 严格剔除 registry、空关联项、pruned 与非法文件名并记告警", () => {
    const warnings: Array<{ info: Record<string, unknown>; msg: string }> = [];
    const log = {
      warn: (info: Record<string, unknown>, msg: string) => warnings.push({ info, msg }),
      error: () => undefined,
    };

    const filtered = filterEligibleArtifacts(
      [
        BASE_ARTIFACT,
        {
          ...BASE_ARTIFACT,
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          targetKind: "registry",
          bindingId: null,
          projectId: null,
          serverId: null,
          declaredPath: "registry",
          fileName: "registry-20261207.json",
        },
        {
          ...BASE_ARTIFACT,
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          bindingId: null,
        },
        {
          ...BASE_ARTIFACT,
          id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          status: "pruned",
        },
        {
          ...BASE_ARTIFACT,
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          fileName: "../escape.tar.gz",
        },
      ],
      { log },
    );

    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe(BASE_ARTIFACT.id);
    expect(filtered[0]?.targetKind).toBe("db");
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });

  it("classifyDrRunStatus 与 isDrStale 按规格边界归类", () => {
    expect(classifyDrRunStatus(2, 0, 0)).toBe("succeeded");
    expect(classifyDrRunStatus(0, 0, 2)).toBe("succeeded");
    expect(classifyDrRunStatus(1, 1, 0)).toBe("partial");
    expect(classifyDrRunStatus(0, 1, 1)).toBe("partial");
    expect(classifyDrRunStatus(0, 2, 0)).toBe("failed");

    const now = new Date("2026-12-08T00:00:00.000Z");
    expect(isDrStale("", now, 168)).toBe(true);
    expect(isDrStale("invalid", now, 168)).toBe(true);
    expect(isDrStale(new Date(now.getTime() - 168 * 3_600_000).toISOString(), now, 168)).toBe(
      false,
    );
    expect(isDrStale(new Date(now.getTime() - 168 * 3_600_000 - 1).toISOString(), now, 168)).toBe(
      true,
    );
  });
});
