import { describe, expect, it } from "vitest";
import {
  DR_POLL_MS,
  drFailedWarningLine,
  drFreshnessInfo,
  drItemStatusInfo,
  drPendingBadgeInfo,
  drRunDetailPollInterval,
  drRunProgress,
  drRunStatusInfo,
  drStatusPollInterval,
  drTargetKindLabel,
  explainDrExtensionFailure,
  extractDrRunningRunId,
  formatDrProgressLine,
  formatDrRunSummaryText,
  formatDrTargetSummary,
  formatPingMs,
  formatUptimePercent,
  uptimeMonitorStatusInfo,
  uptimeStateInfo,
  type DrRunDetail,
  type DrStatus,
} from "./dr-extension.ts";
import { NETWORK_FAILURE } from "./failure.ts";
import { formatLocalTime } from "./time.ts";

describe("异地容灾目标摘要、新鲜度与失败行纯函数（DR-19）", () => {
  it("formatDrTargetSummary 仅拼非密钥四元信息", () => {
    expect(
      formatDrTargetSummary({
        provider: "cos",
        bucket: "dr-bucket-1",
        region: "ap-shanghai",
        prefix: "nexus-dr",
      }),
    ).toBe("cos · dr-bucket-1 · ap-shanghai · nexus-dr");
  });

  it("drFreshnessInfo 区分尚未推送、按天/按小时超警线与已同步", () => {
    const syncedAt = "2026-12-07T08:15:30.000Z";
    expect(drFreshnessInfo({ lastSucceededAt: "", stale: true, staleThresholdHours: 168 })).toEqual(
      {
        tone: "warn",
        label: "尚未推送",
      },
    );
    expect(
      drFreshnessInfo({ lastSucceededAt: syncedAt, stale: true, staleThresholdHours: 168 }),
    ).toEqual({
      tone: "warn",
      label: "超过 7 天未推送",
    });
    expect(
      drFreshnessInfo({ lastSucceededAt: syncedAt, stale: true, staleThresholdHours: 36 }),
    ).toEqual({
      tone: "warn",
      label: "超过 36 小时未推送",
    });
    expect(
      drFreshnessInfo({ lastSucceededAt: syncedAt, stale: false, staleThresholdHours: 168 }),
    ).toEqual({
      tone: "ok",
      label: `已同步 · ${formatLocalTime(syncedAt)}`,
    });
  });

  it("drPendingBadgeInfo 按待推送标记与数量返回提醒徽标", () => {
    expect(drPendingBadgeInfo({ hasNewerBackup: false, pendingArtifactCount: 0 })).toBeNull();
    expect(drPendingBadgeInfo({ hasNewerBackup: false, pendingArtifactCount: 2 })).toBeNull();
    expect(drPendingBadgeInfo({ hasNewerBackup: true, pendingArtifactCount: 3 })).toEqual({
      tone: "warn",
      label: "有 3 份新备份待推送",
    });
    expect(drPendingBadgeInfo({ hasNewerBackup: true, pendingArtifactCount: 0 })).toEqual({
      tone: "warn",
      label: "有新备份待推送",
    });
  });

  it("drFailedWarningLine 仅在无成功或最近失败晚于最近成功时常显", () => {
    const early = "2026-12-07T04:00:00.000Z";
    const late = "2026-12-07T08:00:00.000Z";
    expect(drFailedWarningLine({ lastFailedAt: "", lastSucceededAt: "" })).toBeNull();
    expect(drFailedWarningLine({ lastFailedAt: late, lastSucceededAt: "" })).toBe(
      `最近失败：${formatLocalTime(late)}`,
    );
    expect(drFailedWarningLine({ lastFailedAt: late, lastSucceededAt: early })).toBe(
      `最近失败：${formatLocalTime(late)}`,
    );
    expect(drFailedWarningLine({ lastFailedAt: early, lastSucceededAt: late })).toBeNull();
    expect(drFailedWarningLine({ lastFailedAt: late, lastSucceededAt: late })).toBeNull();
  });
});

describe("异地容灾进度、状态映射与轮询纯函数（DR-11、DR-19）", () => {
  it("drRunProgress 与 formatDrProgressLine 准确计算进度与防越界", () => {
    expect(
      drRunProgress({ completedItems: 0, totalItems: 0, uploadedBytes: 0, totalBytes: 0 }),
    ).toEqual({
      completed: 0,
      total: 0,
      max: 1,
      percent: 0,
      uploadedBytes: 0,
      totalBytes: 0,
    });
    expect(
      drRunProgress({
        completedItems: 1,
        totalItems: 2,
        uploadedBytes: 4096,
        totalBytes: 12 * 1024,
      }),
    ).toEqual({
      completed: 1,
      total: 2,
      max: 2,
      percent: 50,
      uploadedBytes: 4096,
      totalBytes: 12 * 1024,
    });
    expect(
      drRunProgress({
        completedItems: 5,
        totalItems: 3,
        uploadedBytes: -10,
        totalBytes: -5,
      }),
    ).toEqual({
      completed: 3,
      total: 3,
      max: 3,
      percent: 100,
      uploadedBytes: 0,
      totalBytes: 0,
    });
    expect(
      formatDrProgressLine({
        completedItems: 1,
        totalItems: 2,
        uploadedBytes: 4096,
        totalBytes: 12 * 1024,
      }),
    ).toBe("已完成 1 / 2 项（50%） · 已上传 4.0 KB / 12 KB");
  });

  it("运行状态、明细状态、目标类型与摘要文案映射完整", () => {
    expect(drRunStatusInfo("running")).toEqual({ tone: "neutral", label: "进行中" });
    expect(drRunStatusInfo("succeeded")).toEqual({ tone: "ok", label: "成功" });
    expect(drRunStatusInfo("partial")).toEqual({ tone: "warn", label: "部分失败" });
    expect(drRunStatusInfo("failed")).toEqual({ tone: "fail", label: "失败" });
    expect(drRunStatusInfo("interrupted")).toEqual({ tone: "warn", label: "已中断" });

    expect(drItemStatusInfo("succeeded")).toEqual({ tone: "ok", label: "成功" });
    expect(drItemStatusInfo("failed")).toEqual({ tone: "fail", label: "失败" });
    expect(drItemStatusInfo("skipped")).toEqual({ tone: "neutral", label: "跳过" });

    expect(drTargetKindLabel("db")).toBe("SQLite 数据库");
    expect(drTargetKindLabel("file")).toBe("文件");
    expect(drTargetKindLabel("dir")).toBe("目录归档");

    expect(
      formatDrRunSummaryText({
        status: "running",
        summary: "",
        succeededCount: 0,
        failedCount: 0,
        skippedCount: 0,
      }),
    ).toBe("容灾推送进行中…");
    expect(
      formatDrRunSummaryText({
        status: "partial",
        summary: "成功 2 项，跳过 0 项，失败 1 项",
        succeededCount: 2,
        failedCount: 1,
        skippedCount: 0,
      }),
    ).toBe("成功 2 项，跳过 0 项，失败 1 项");
    expect(
      formatDrRunSummaryText({
        status: "succeeded",
        summary: "",
        succeededCount: 2,
        failedCount: 0,
        skippedCount: 1,
      }),
    ).toBe("成功 2 项，跳过 1 项，失败 0 项");
  });

  it("仅在运行中按 3 秒轮询，收场或失败即停轮", () => {
    const idleStatus: DrStatus = {
      target: { provider: "cos", bucket: "b-1", region: "ap-test", prefix: "nexus-dr" },
      runningRunId: null,
      lastSucceededAt: "",
      lastFailedAt: "",
      lastRun: null,
      stale: true,
      staleThresholdHours: 168,
      keepCopies: 7,
      latestBackupAt: "",
      eligibleArtifactCount: 0,
      pendingArtifactCount: 0,
      hasNewerBackup: false,
    };

    expect(drStatusPollInterval({ ok: true, data: idleStatus }, null)).toBe(false);
    expect(drStatusPollInterval({ ok: true, data: idleStatus }, "run-1")).toBe(DR_POLL_MS);
    expect(
      drStatusPollInterval({ ok: true, data: { ...idleStatus, runningRunId: "run-2" } }, null),
    ).toBe(DR_POLL_MS);
    expect(drStatusPollInterval(undefined, null)).toBe(false);

    const runningDetail: DrRunDetail = {
      run: {
        id: "run-1",
        trigger: "manual",
        provider: "cos",
        status: "running",
        force: false,
        projectId: null,
        createdById: null,
        startedAt: "2026-12-07T08:00:00.000Z",
        finishedAt: "",
        totalItems: 2,
        completedItems: 0,
        succeededCount: 0,
        failedCount: 0,
        skippedCount: 0,
        totalBytes: 12288,
        uploadedBytes: 0,
        currentLabel: "db · data/app.db",
        summary: "",
      },
      items: [],
    };

    expect(drRunDetailPollInterval({ ok: true, data: runningDetail })).toBe(DR_POLL_MS);
    expect(
      drRunDetailPollInterval({
        ok: true,
        data: { ...runningDetail, run: { ...runningDetail.run, status: "succeeded" } },
      }),
    ).toBe(false);
    expect(drRunDetailPollInterval(undefined)).toBe(false);
  });
});

describe("错误翻译、409 编号提取与存活监控格式化（DR-10、DR-19）", () => {
  it("安全提取 409 runningRunId 并翻译专属错误码与 500 请求号", () => {
    expect(
      extractDrRunningRunId({
        error: {
          code: "dr_already_running",
          message: "running",
          requestId: "req-1",
          details: { runningRunId: "11111111-1111-4111-8111-111111111111" },
        },
      }),
    ).toBe("11111111-1111-4111-8111-111111111111");
    expect(extractDrRunningRunId(null)).toBeNull();
    expect(extractDrRunningRunId({ error: { details: { runningRunId: "" } } })).toBeNull();
    expect(extractDrRunningRunId({ error: { details: {} } })).toBeNull();

    expect(
      explainDrExtensionFailure({
        status: 409,
        code: "dr_already_running",
        message: "running",
        requestId: "req-409-a",
      }),
    ).toEqual({
      title: "已有一次异地容灾推送在运行",
      detail: expect.stringContaining("等待"),
    });

    expect(
      explainDrExtensionFailure({
        status: 409,
        code: "dr_no_artifacts",
        message: "empty",
        requestId: "req-409-b",
      }),
    ).toEqual({
      title: "当前没有可推送的工程备份",
      detail: expect.stringContaining("备份运维"),
    });

    expect(
      explainDrExtensionFailure({
        status: 500,
        code: "internal_error",
        message: "boom",
        requestId: "req-dr-500",
      }),
    ).toMatchObject({
      title: "服务器出了问题",
      requestId: "req-dr-500",
    });

    expect(explainDrExtensionFailure(NETWORK_FAILURE)).toMatchObject({
      title: "连不上服务器",
    });
  });

  it("Uptime 状态映射、可用率与延迟格式化覆盖边界值", () => {
    expect(uptimeMonitorStatusInfo("up")).toEqual({ tone: "ok", label: "正常" });
    expect(uptimeMonitorStatusInfo("down")).toEqual({ tone: "fail", label: "异常" });
    expect(uptimeMonitorStatusInfo("pending")).toEqual({ tone: "warn", label: "待定" });
    expect(uptimeMonitorStatusInfo("maintenance")).toEqual({ tone: "warn", label: "维护" });
    expect(uptimeMonitorStatusInfo("unknown")).toEqual({ tone: "neutral", label: "未知" });

    expect(uptimeStateInfo("ok")).toEqual({ tone: "ok", label: "实时" });
    expect(uptimeStateInfo("degraded")).toEqual({ tone: "warn", label: "缓存降级" });
    expect(uptimeStateInfo("unavailable")).toEqual({ tone: "fail", label: "暂不可达" });

    expect(formatUptimePercent(99.98)).toBe("99.98%");
    expect(formatUptimePercent(87.5)).toBe("87.50%");
    expect(formatUptimePercent(120)).toBe("100.00%");
    expect(formatUptimePercent(-2)).toBe("0.00%");
    expect(formatUptimePercent(null)).toBe("—");
    expect(formatUptimePercent(Number.NaN)).toBe("—");

    expect(formatPingMs(14)).toBe("14 ms");
    expect(formatPingMs(14.6)).toBe("15 ms");
    expect(formatPingMs(0)).toBe("0 ms");
    expect(formatPingMs(-3)).toBe("0 ms");
    expect(formatPingMs(null)).toBe("—");
  });
});
