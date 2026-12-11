import { describe, expect, it } from "vitest";
import {
  BACKUP_POLL_MS,
  bindingFreshnessInfo,
  buildBackupNameIndex,
  explainBackupFailure,
  extractRunningRunId,
  formatBindingSnapshotMeta,
  formatFailedLine,
  formatRegistrySnapshotMeta,
  formatRunSummaryText,
  formatScheduleLine,
  itemStatusInfo,
  registryFreshnessInfo,
  resolveTargetNames,
  runDetailPollInterval,
  runStatusInfo,
  scopeLabel,
  statusPollInterval,
  targetKindLabel,
  triggerLabel,
  type BackupRunDetail,
  type BackupStatus,
} from "./backup.ts";
import type { DataMapResponse } from "./data-map.ts";
import type { ProdAdminApp } from "./portal.ts";
import { formatLocalTime } from "./time.ts";

describe("备份定时计划与状态展示纯函数（BK-18）", () => {
  it("formatScheduleLine 覆盖开启带下次时间、开启无下次时间、关闭与个位补零", () => {
    const nextIso = "2026-12-08T04:05:00.000Z";
    expect(formatScheduleLine({ enabled: true, hour: 4, minute: 5, nextRunAt: nextIso })).toBe(
      `每日 04:05 自动备份 · 下次 ${formatLocalTime(nextIso)}`,
    );
    expect(formatScheduleLine({ enabled: true, hour: 4, minute: 33, nextRunAt: "" })).toBe(
      "每日 04:33 自动备份",
    );
    expect(formatScheduleLine({ enabled: false, hour: 4, minute: 33, nextRunAt: nextIso })).toBe(
      "自动备份已关闭",
    );
  });

  it("bindingFreshnessInfo 区分零份、超警线陈旧与正常", () => {
    expect(bindingFreshnessInfo({ count: 0, stale: true })).toEqual({
      tone: "warn",
      label: "还没有备份",
    });
    expect(bindingFreshnessInfo({ count: 2, stale: true })).toEqual({
      tone: "warn",
      label: "超过一天没有备份",
    });
    expect(bindingFreshnessInfo({ count: 2, stale: false })).toEqual({
      tone: "ok",
      label: "正常",
    });
  });

  it("registryFreshnessInfo 覆盖已关闭、零代、超警线与正常", () => {
    expect(registryFreshnessInfo({ enabled: false, count: 0, stale: false })).toEqual({
      tone: "neutral",
      label: "已关闭",
    });
    expect(registryFreshnessInfo({ enabled: true, count: 0, stale: true })).toEqual({
      tone: "warn",
      label: "还没有备份",
    });
    expect(registryFreshnessInfo({ enabled: true, count: 5, stale: true })).toEqual({
      tone: "warn",
      label: "超过一天没有备份",
    });
    expect(registryFreshnessInfo({ enabled: true, count: 5, stale: false })).toEqual({
      tone: "ok",
      label: "正常",
    });
  });

  it("formatBindingSnapshotMeta 与 formatRegistrySnapshotMeta 走统一时间与字节格式", () => {
    const at = "2026-12-07T04:33:00.000Z";
    expect(formatBindingSnapshotMeta({ count: 0, latestAt: "", latestSize: 0 })).toBe(
      "0 份 · 尚无备份产物",
    );
    expect(formatBindingSnapshotMeta({ count: 2, latestAt: at, latestSize: 12 * 1024 })).toBe(
      `2 份 · 最新 ${formatLocalTime(at)} · 12 KB`,
    );
    expect(formatBindingSnapshotMeta({ count: 1, latestAt: at, latestSize: 0 })).toBe(
      `1 份 · 最新 ${formatLocalTime(at)}`,
    );

    expect(
      formatRegistrySnapshotMeta({ count: 0, keepCount: 14, latestAt: "", latestSize: 0 }),
    ).toBe("0 / 14 代 · 尚无快照");
    expect(
      formatRegistrySnapshotMeta({ count: 3, keepCount: 14, latestAt: at, latestSize: 4096 }),
    ).toBe(`3 / 14 代 · 最新 ${formatLocalTime(at)} · 4.0 KB`);
  });

  it("formatFailedLine 在空串时返回 null，有值时格式化为本地时间", () => {
    const failedAt = "2026-12-07T04:34:12.000Z";
    expect(formatFailedLine("")).toBeNull();
    expect(formatFailedLine(failedAt)).toBe(`最近失败：${formatLocalTime(failedAt)}`);
  });

  it("运行状态、明细状态、触发方式、范围与目标类型映射完整", () => {
    expect(runStatusInfo("running")).toEqual({ tone: "neutral", label: "进行中" });
    expect(runStatusInfo("succeeded")).toEqual({ tone: "ok", label: "成功" });
    expect(runStatusInfo("partial")).toEqual({ tone: "warn", label: "部分失败" });
    expect(runStatusInfo("failed")).toEqual({ tone: "fail", label: "失败" });
    expect(runStatusInfo("interrupted")).toEqual({ tone: "warn", label: "已中断" });

    expect(itemStatusInfo("succeeded")).toEqual({ tone: "ok", label: "成功" });
    expect(itemStatusInfo("failed")).toEqual({ tone: "fail", label: "失败" });
    expect(itemStatusInfo("skipped")).toEqual({ tone: "neutral", label: "跳过" });

    expect(triggerLabel("manual")).toBe("手动");
    expect(triggerLabel("scheduled")).toBe("定时");
    expect(scopeLabel("all")).toBe("全部");
    expect(scopeLabel("projects")).toBe("仅工程");
    expect(scopeLabel("registry")).toBe("仅本机快照");

    expect(targetKindLabel("db")).toBe("SQLite 数据库");
    expect(targetKindLabel("file")).toBe("文件");
    expect(targetKindLabel("dir")).toBe("目录归档");
    expect(targetKindLabel("registry")).toBe("本机快照");

    expect(
      formatRunSummaryText({
        status: "running",
        summary: "",
        succeededCount: 0,
        failedCount: 0,
        skippedCount: 0,
      }),
    ).toBe("备份执行中…");
    expect(
      formatRunSummaryText({
        status: "partial",
        summary: "成功 2 项，失败 1 项，跳过 0 项",
        succeededCount: 2,
        failedCount: 1,
        skippedCount: 0,
      }),
    ).toBe("成功 2 项，失败 1 项，跳过 0 项");
    expect(
      formatRunSummaryText({
        status: "succeeded",
        summary: "",
        succeededCount: 3,
        failedCount: 0,
        skippedCount: 1,
      }),
    ).toBe("成功 3 项，失败 0 项，跳过 1 项");
  });
});

describe("名称索引与解析（覆盖多服务器落点、本机快照与已删历史）", () => {
  it("合并 portal 应用清单与 data-map 落点名称，并对未知编号安全回落", () => {
    const apps: ProdAdminApp[] = [
      {
        projectId: "11111111-1111-4111-8111-111111111111",
        slug: "crm",
        displayName: "客户关系系统",
        avatar: "",
        deployed: true,
        entry: {
          entryMode: "subpath",
          subpath: "",
          externalUrl: "",
          icon: "",
          description: "",
          category: "",
          published: true,
          sortOrder: 0,
        },
        resolvedEntryUrl: "/crm/",
        authority: {
          serverId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          serverName: "生产一",
          health: "healthy",
          runningVersion: "abc1234",
          deployedCommit: "abc1234567890abcdef1234567890abcdef12345",
          deployedAt: "2026-12-07T01:00:00.000Z",
          healthCheckedAt: "2026-12-07T01:05:00.000Z",
        },
        enabledBindingCount: 1,
        groupCount: 1,
        zeroGroupWarning: false,
      },
    ];

    const dataMap = {
      generatedAt: "2026-12-07T02:00:00.000Z",
      projects: [
        {
          projectId: "11111111-1111-4111-8111-111111111111",
          slug: "crm",
          displayName: "客户关系系统",
          authority: {
            state: "single",
            serverId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            serverName: "生产一",
          },
          locations: [
            {
              bindingId: "b-1",
              serverId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              serverName: "生产一",
            },
            {
              bindingId: "b-2",
              serverId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              serverName: "备机二",
            },
          ],
        },
        {
          projectId: "22222222-2222-4222-8222-222222222222",
          slug: "only-slug",
          displayName: "",
          authority: { state: "none", serverId: "", serverName: "" },
          locations: [],
        },
      ],
    } as unknown as DataMapResponse;

    const index = buildBackupNameIndex(apps, dataMap);
    expect(
      resolveTargetNames(
        {
          projectId: "11111111-1111-4111-8111-111111111111",
          serverId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        },
        index,
      ),
    ).toEqual({ projectName: "客户关系系统", serverName: "备机二" });

    expect(
      resolveTargetNames(
        {
          projectId: "22222222-2222-4222-8222-222222222222",
          serverId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        },
        index,
      ),
    ).toEqual({ projectName: "only-slug", serverName: "服务器 cccccccc" });

    expect(
      resolveTargetNames({ projectId: null, serverId: null, targetKind: "registry" }, index),
    ).toEqual({ projectName: "平台本机快照", serverName: "本机隔离" });

    expect(
      resolveTargetNames(
        { projectId: "99999999-1111-4111-8111-111111111111", serverId: null },
        index,
      ),
    ).toEqual({ projectName: "工程 99999999", serverName: "未关联服务器" });
  });
});

describe("轮询节拍与错误翻译（BK-05、BK-18）", () => {
  it("仅在运行中按 3 秒轮询，收场或失败即停轮", () => {
    const idleStatus = {
      schedule: { enabled: true, hour: 4, minute: 33, nextRunAt: "" },
      runningRunId: null,
      bindings: [],
      registry: {
        enabled: true,
        count: 0,
        latestAt: "",
        latestSize: 0,
        lastFailedAt: "",
        stale: true,
        keepCount: 14,
      },
      staleCount: 0,
      failedBindingCount: 0,
      keepCount: 2,
      staleThresholdHours: 26,
    } satisfies BackupStatus;

    expect(statusPollInterval({ ok: true, data: idleStatus }, null)).toBe(false);
    expect(statusPollInterval({ ok: true, data: idleStatus }, "run-1")).toBe(BACKUP_POLL_MS);
    expect(
      statusPollInterval({ ok: true, data: { ...idleStatus, runningRunId: "run-2" } }, null),
    ).toBe(BACKUP_POLL_MS);
    expect(statusPollInterval(undefined, null)).toBe(false);

    const runningDetail = {
      run: {
        id: "run-1",
        trigger: "manual",
        scope: "all",
        status: "running",
        createdById: null,
        startedAt: "2026-12-07T04:00:00.000Z",
        finishedAt: "",
        succeededCount: 0,
        failedCount: 0,
        skippedCount: 0,
        totalBytes: 0,
        summary: "",
      },
      items: [],
    } satisfies BackupRunDetail;

    expect(runDetailPollInterval({ ok: true, data: runningDetail })).toBe(BACKUP_POLL_MS);
    expect(
      runDetailPollInterval({
        ok: true,
        data: { ...runningDetail, run: { ...runningDetail.run, status: "succeeded" } },
      }),
    ).toBe(false);
    expect(runDetailPollInterval(undefined)).toBe(false);
  });

  it("提取 409 runningRunId 并正确翻译 backup_already_running 与 500 请求号", () => {
    expect(
      extractRunningRunId({
        error: {
          code: "backup_already_running",
          message: "running",
          requestId: "r-409",
          details: { runningRunId: "11111111-1111-4111-8111-111111111111" },
        },
      }),
    ).toBe("11111111-1111-4111-8111-111111111111");
    expect(extractRunningRunId(null)).toBeNull();
    expect(extractRunningRunId({ error: { details: { runningRunId: "" } } })).toBeNull();

    expect(
      explainBackupFailure({
        status: 409,
        code: "backup_already_running",
        message: "已有一次备份运行正在进行",
        requestId: "req-409",
      }),
    ).toEqual({
      title: "已有一次备份在运行",
      detail: expect.stringContaining("等待"),
    });

    expect(
      explainBackupFailure({
        status: 500,
        code: "internal_error",
        message: "boom",
        requestId: "req-backup-500",
      }),
    ).toMatchObject({
      title: "服务器出了问题",
      requestId: "req-backup-500",
    });
  });
});
