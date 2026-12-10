import { Button, ConfirmButton, InlineCode, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { CloudUpload, RefreshCw } from "lucide-react";
import {
  drFailedWarningLine,
  drFreshnessInfo,
  drPendingBadgeInfo,
  drRunProgress,
  formatDrProgressLine,
  formatDrTargetSummary,
} from "../../lib/dr-extension.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { DrOpsModel } from "../../lib/use-dr-extension.ts";
import { DrRunsList } from "./dr-runs-list.tsx";

/**
 * 生产管理台「异地容灾」可选扩展面板（规格 DR-19；设计 P6 §4.2，2026-12-07 W5-P6-FE）。
 * - 顶部摘要区展示脱敏目标四元组、新鲜度徽标、新备份待推送提醒与失败常显行；
 * - 手动推云走 ConfirmButton 两步确认（8 秒自动复原，零原生弹窗）；
 * - 推送中用 Notice tone="info" + 原生语义 <progress>（零行内 style=）每 3 秒展示实时进度；
 * - 下方列出最近推送历史并支持按需展开逐项明细。
 */
export function DrOpsPanel({ model }: { model: DrOpsModel }) {
  const { status, activeRun } = model;
  const freshness = status !== undefined ? drFreshnessInfo(status) : null;
  const pendingBadge = status !== undefined ? drPendingBadgeInfo(status) : null;
  const failedLine = status !== undefined ? drFailedWarningLine(status) : null;
  const progress = activeRun !== null ? drRunProgress(activeRun) : null;

  return (
    <Panel
      title="异地容灾"
      icon={<CloudUpload />}
      aria-label="异地容灾"
      actions={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="刷新异地容灾状态"
          onClick={model.refresh}
        >
          <RefreshCw />
        </Button>
      }
    >
      <div className="space-y-4">
        {model.triggerFailure !== null ? (
          <Notice
            tone="error"
            title={model.triggerFailure.title}
            requestId={model.triggerFailure.requestId}
          >
            {model.triggerFailure.detail}
          </Notice>
        ) : null}

        {model.statusFailure !== null ? (
          <Notice
            tone="error"
            title="异地容灾状态拉取失败"
            requestId={model.statusFailure.requestId}
          >
            {model.statusFailure.detail}
          </Notice>
        ) : null}

        {model.isRunning ? (
          <Notice tone="info" title="异地容灾推送进行中">
            {activeRun !== null && progress !== null ? (
              <div className="space-y-2">
                <p className="font-mono text-caption tabular-nums text-foreground">
                  {formatDrProgressLine(activeRun)}
                </p>
                <progress
                  value={progress.completed}
                  max={progress.max}
                  aria-label="异地容灾推送进度"
                  className="h-1.5 w-full overflow-hidden rounded-full bg-fill accent-primary [&::-webkit-progress-bar]:bg-fill [&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary"
                />
                {activeRun.currentLabel !== "" ? (
                  <p className="flex flex-wrap items-center gap-1.5 text-caption text-ink-2">
                    <span>当前项</span>
                    <InlineCode className="whitespace-normal break-all">
                      {activeRun.currentLabel}
                    </InlineCode>
                  </p>
                ) : null}
                <p className="text-caption text-ink-2">
                  开始于 {formatLocalTime(activeRun.startedAt)}，页面每 3 秒自动刷新进度直至收场。
                </p>
              </div>
            ) : (
              <p className="text-caption text-ink-2">
                正在将最新保留的工程备份推送至异地对象存储，页面每 3 秒自动刷新进度直至收场。
              </p>
            )}
          </Notice>
        ) : null}

        {model.statusPending ? <p className="text-ink-2">正在加载异地容灾状态……</p> : null}

        {status !== undefined && freshness !== null ? (
          <div className="flex flex-col gap-3 rounded-card border border-border bg-fill px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <InlineCode className="whitespace-normal break-all">
                  {formatDrTargetSummary(status.target)}
                </InlineCode>
                <span className="text-caption text-ink-3">
                  每路径保留 {String(status.keepCopies)} 份 · 警线{" "}
                  {String(status.staleThresholdHours)} 小时
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={freshness.tone}>{freshness.label}</StatusBadge>
                {pendingBadge !== null ? (
                  <StatusBadge tone={pendingBadge.tone}>{pendingBadge.label}</StatusBadge>
                ) : null}
                <span className="text-caption text-ink-3">
                  {status.latestBackupAt !== ""
                    ? `本地最新备份 ${formatLocalTime(status.latestBackupAt)} · 可推送 ${String(status.eligibleArtifactCount)} 项`
                    : `可推送 ${String(status.eligibleArtifactCount)} 项（不含平台本机快照）`}
                </span>
              </div>

              {failedLine !== null ? (
                <p className="font-mono text-caption tabular-nums text-destructive">{failedLine}</p>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center justify-end">
              <ConfirmButton
                variant="default"
                size="sm"
                disabled={model.busy}
                aria-busy={model.busy}
                confirmLabel="再点一次确认推云"
                confirmTitle="将手动把最新保留的工程备份推送至异地对象存储，不含平台本机快照"
                onConfirm={() => void model.triggerRun()}
              >
                {model.busy ? <RefreshCw /> : <CloudUpload />}
                {model.busy ? "推送进行中…" : "手动推云"}
              </ConfirmButton>
            </div>
          </div>
        ) : null}

        <DrRunsList
          runs={model.runs}
          pending={model.runsPending}
          failure={model.runsFailure}
          nameIndex={model.nameIndex}
        />
      </div>
    </Panel>
  );
}
