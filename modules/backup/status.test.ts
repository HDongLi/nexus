import { eventName } from "@nexus/contracts";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { GitRunner } from "@nexus/projects";
import type { Executor } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import {
  BACKUP_EVENT_TYPES,
  BACKUP_RUN_FAILED,
  BACKUP_RUN_INTERRUPTED,
  BACKUP_RUN_PARTIAL,
  BACKUP_RUN_STARTED,
  BACKUP_RUN_SUCCEEDED,
  payloadSchemas,
} from "./events.ts";
import { createBackupModule } from "./index.ts";
import { pgEnvFromUrl, RegistryBackupError } from "./registry-backup.ts";
import { createBackupRepo, type BackupArtifactRow } from "./repo.ts";
import { classifyRunStatus, isBackupStale, isBindingFailed } from "./shared.ts";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const HOURS = 3_600_000;

describe("26 小时新鲜度与失败判定纯函数（规格 BK-12、BK-13）", () => {
  it("isBackupStale 表驱动：2 小时前、恰 26 小时、26 小时零 1 秒前、0 份、空时刻", () => {
    const twoHoursAgo = new Date(NOW.getTime() - 2 * HOURS).toISOString();
    const exact26h = new Date(NOW.getTime() - 26 * HOURS).toISOString();
    const over26h1s = new Date(NOW.getTime() - (26 * HOURS + 1000)).toISOString();

    expect(isBackupStale(1, twoHoursAgo, NOW, 26)).toBe(false);
    expect(isBackupStale(1, exact26h, NOW, 26)).toBe(false);
    expect(isBackupStale(1, over26h1s, NOW, 26)).toBe(true);
    expect(isBackupStale(0, twoHoursAgo, NOW, 26)).toBe(true);
    expect(isBackupStale(2, "", NOW, 26)).toBe(true);
  });

  it("isBindingFailed 表驱动：无失败、从未成功却失败、先败后成、先成后败", () => {
    const t1 = "2026-12-05T04:33:00.000Z";
    const t2 = "2026-12-06T04:33:00.000Z";
    expect(isBindingFailed(t2, "")).toBe(false);
    expect(isBindingFailed("", "")).toBe(false);
    expect(isBindingFailed("", t1)).toBe(true);
    expect(isBindingFailed(t2, t1)).toBe(false);
    expect(isBindingFailed(t1, t2)).toBe(true);
    expect(isBindingFailed(t2, t2)).toBe(false);
  });

  it("classifyRunStatus 终态归类准确", () => {
    expect(classifyRunStatus(0, 0)).toBe("succeeded");
    expect(classifyRunStatus(3, 0)).toBe("succeeded");
    expect(classifyRunStatus(2, 1)).toBe("partial");
    expect(classifyRunStatus(0, 2)).toBe("failed");
  });
});

describe("五类事件名与严格 payload 校验（规格 BK-16、BK-04）", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const actorId = "22222222-2222-4222-8222-222222222222";

  it("五类事件名全部通过 @nexus/contracts 的 eventName", () => {
    expect(BACKUP_EVENT_TYPES).toHaveLength(5);
    for (const type of BACKUP_EVENT_TYPES) {
      expect(eventName.safeParse(type).success, type).toBe(true);
    }
  });

  it("合法 payload 全部放行，夹带路径/stderr/表外键当场拒绝", () => {
    const validCases = [
      [BACKUP_RUN_STARTED, { runId, trigger: "manual", scope: "all", actorId }],
      [BACKUP_RUN_STARTED, { runId, trigger: "scheduled", scope: "all", actorId: null }],
      [
        BACKUP_RUN_SUCCEEDED,
        {
          runId,
          trigger: "manual",
          scope: "projects",
          succeededCount: 2,
          skippedCount: 1,
          totalBytes: 8192,
        },
      ],
      [
        BACKUP_RUN_PARTIAL,
        {
          runId,
          trigger: "scheduled",
          scope: "all",
          succeededCount: 1,
          failedCount: 1,
          skippedCount: 0,
          totalBytes: 4096,
        },
      ],
      [
        BACKUP_RUN_FAILED,
        { runId, trigger: "manual", scope: "registry", failedCount: 1, skippedCount: 0 },
      ],
      [BACKUP_RUN_INTERRUPTED, { runId, trigger: "manual", scope: "all" }],
    ] as const;

    for (const [type, payload] of validCases) {
      expect(payloadSchemas[type].safeParse(payload).success, type).toBe(true);
      expect(
        payloadSchemas[type].safeParse({ ...payload, stderr: "/srv/secret" }).success,
        `${type} extra key`,
      ).toBe(false);
    }
  });
});

describe("pgEnvFromUrl 口令隔离（规格 BK-09）", () => {
  it("从 DATABASE_URL 解析出 libpq 环境变量，非法连接串抛出安全错误", () => {
    expect(
      pgEnvFromUrl("postgres://appuser:s3cr3t@db.example.test:5432/nexusdb?sslmode=require"),
    ).toEqual({
      PGHOST: "db.example.test",
      PGPORT: "5432",
      PGUSER: "appuser",
      PGPASSWORD: "s3cr3t",
      PGDATABASE: "nexusdb",
      PGSSLMODE: "require",
    });
    expect(() => pgEnvFromUrl("not-a-valid-url")).toThrow(RegistryBackupError);
  });
});

describe("Track P6 只读扩展出口 listLatestRetainedArtifacts（规格 BK-17）", () => {
  it("仅返回工程最新保留产物，严格滤除 registry 类型产物", async () => {
    const t = new Date("2026-12-06T04:33:00.000Z");
    const fakeRows: BackupArtifactRow[] = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        bindingId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        projectId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        serverId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        targetKind: "db",
        declaredPath: "data/app.db",
        fileName: "20261206-043300-11111111-app.db",
        sizeBytes: 4096,
        sha256: "a".repeat(64),
        status: "retained",
        createdAt: t,
        prunedAt: null,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        bindingId: null,
        projectId: null,
        serverId: null,
        targetKind: "registry",
        declaredPath: "registry",
        fileName: "20261206-043300-22222222-registry.json",
        sizeBytes: 1024,
        sha256: "b".repeat(64),
        status: "retained",
        createdAt: t,
        prunedAt: null,
      },
    ];
    const repo = { ...createBackupRepo(), listLatestRetainedArtifacts: async () => fakeRows };
    const mod = createBackupModule({
      db: {} as Db,
      repo,
      eventLog: {} as EventLog,
      allBindings: async () => [],
      servers: { connectionOf: async () => undefined, factsOf: async () => undefined },
      executor: { configured: true } as Executor,
      git: {} as GitRunner,
      repoPathOf: (id) => id,
      backupRoot: "/tmp/unused",
      tuning: { autoEnabled: false },
    });

    const latest = await mod.service.listLatestRetainedArtifacts();
    expect(latest).toHaveLength(1);
    expect(latest[0]?.targetKind).toBe("db");
    expect(latest.some((a) => a.targetKind === "registry")).toBe(false);
  });
});
