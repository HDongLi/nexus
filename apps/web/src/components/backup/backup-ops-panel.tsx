import { Button, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { HardDrive, Play, RefreshCw } from "lucide-react";
import { formatScheduleLine } from "../../lib/backup.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { BackupOpsModel } from "../../lib/use-backup.ts";
import { BackupRunsList } from "./backup-runs-list.tsx";
import { BackupTargetsList } from "./backup-targets-list.tsx";

/**
 * 生产管理台「备份运维」面板（规格 BK-18；设计 P3「界面设计」，2026-12-07 W2-P3-FE）。
 * 三个分区：顶部摘要与操作行（定时计划、陈旧/失败计数徽标、「立即备份全部」）、
 * 落点与本机注册表状态表、最近运行历史与可展开逐项明细。
 */
export function BackupOpsPanel({ model }: { model: BackupOpsModel }) {
  const { status } = model;

  return (
    <Panel
      title="备份运维"
      icon={<HardDrive />}
      aria-label="备份运维"
      actions={
        <Button variant="ghost" size="icon-sm" aria-label="刷新备份状态" onClick={model.refresh}>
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
          <Notice tone="error" title="备份状态拉取失败" requestId={model.statusFailure.requestId}>
            {model.statusFailure.detail}
          </Notice>
        ) : null}

        {model.isRunning ? (
          <Notice tone="info" title="备份进行中">
            {model.activeRun !== null
              ? `开始于 ${formatLocalTime(model.activeRun.startedAt)}，页面每 3 秒自动刷新状态与明细直至收场。`
              : "正在执行生产数据与本机快照备份，页面每 3 秒自动刷新进度直至收场。"}
          </Notice>
        ) : null}

        {model.statusPending ? <p className="text-ink-2">正在加载备份状态……</p> : null}

        {status !== undefined ? (
          <>
            {/* 顶部摘要与操作行 */}
            <div className="flex flex-col gap-3 rounded-card border border-border bg-fill px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1 space-y-2">
                <p className="text-ui text-ink-2">{formatScheduleLine(status.schedule)}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone={status.staleCount > 0 ? "warn" : "ok"}>
                    陈旧落点 {String(status.staleCount)}
                  </StatusBadge>
                  <StatusBadge tone={status.failedBindingCount > 0 ? "fail" : "ok"}>
                    失败落点 {String(status.failedBindingCount)}
                  </StatusBadge>
                  <span className="text-caption text-ink-3">
                    每路径保留 {String(status.keepCount)} 份 · 警线{" "}
                    {String(status.staleThresholdHours)} 小时
                  </span>
                </div>
              </div>

              <div className="flex shrink-0 items-center justify-end">
                <Button
                  variant="default"
                  size="sm"
                  disabled={model.busy}
                  aria-busy={model.busy}
                  onClick={() => void model.triggerAll()}
                >
                  {model.busy ? <RefreshCw /> : <Play />}
                  {model.busy ? "备份进行中…" : "立即备份全部"}
                </Button>
              </div>
            </div>

            <BackupTargetsList status={status} nameIndex={model.nameIndex} />
          </>
        ) : null}

        <BackupRunsList
          runs={model.runs}
          pending={model.runsPending}
          failure={model.runsFailure}
          nameIndex={model.nameIndex}
        />
      </div>
    </Panel>
  );
}
