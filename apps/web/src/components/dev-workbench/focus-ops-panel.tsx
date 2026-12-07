import { InlineCode, Notice, Panel, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { Server } from "lucide-react";
import { KIND_LABELS, jobStatusInfo, type DataJobList } from "../../lib/data-jobs.ts";
import { authorityLine, type DataMapResponse } from "../../lib/data-map.ts";
import { healthInfo, healthTitle, shortReleaseCommit, type BindingList } from "../../lib/deploy.ts";
import type { WorkbenchProjectRow, WorkbenchReceiptItem } from "../../lib/dev-workbench.ts";
import type { Explanation } from "../../lib/failure.ts";
import { receiptStatusInfo } from "../../lib/receipt-inbox.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";

export interface FocusOpsPanelProps {
  row: WorkbenchProjectRow;
  bindings: StickySource<BindingList>;
  dataMap: StickySource<DataMapResponse>;
  dataJobs: StickySource<DataJobList>;
  receipts: readonly WorkbenchReceiptItem[];
  receiptsLoaded: boolean;
  receiptFailure: Explanation | null;
}

const MAX_RECENT_JOBS = 5;
const MAX_WARNING_REASONS = 3;

/**
 * 聚焦区「发布、数据与回执」三段紧凑卡（Phase 2A D1，DW-12、DW-13，2026-12-07）：
 * - 发布绑定与数据地图直接从已拉取的全局源按当前工程本地过滤（零额外请求）；
 * - 数据工单展示当前工程最近 5 条；
 * - 近期回执直接从全局 useReceiptInbox 本地裁剪最近 5 条；
 * - 任一数据源失败均仅在对应子区块内常显 Notice（带 requestId）并保留既有快照。
 */
export function FocusOpsPanel({
  row,
  bindings,
  dataMap,
  dataJobs,
  receipts,
  receiptsLoaded,
  receiptFailure,
}: FocusOpsPanelProps) {
  const projectId = row.project.id;
  const serverNameById = new Map<string, string>();
  if (row.dataMap !== undefined) {
    for (const loc of row.dataMap.locations) {
      if (loc.serverName !== "") serverNameById.set(loc.serverId, loc.serverName);
    }
  }
  const recentJobs =
    dataJobs.data !== null ? dataJobs.data.dataJobs.slice(0, MAX_RECENT_JOBS) : null;

  return (
    <Panel title="发布、数据与回执" icon={<Server />} aria-label="聚焦发布数据与回执">
      <div className="divide-y divide-border">
        {/* 1. 发布绑定 */}
        <section aria-label="本工程发布绑定" className="space-y-3 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-ui font-medium text-foreground">
              发布绑定（{String(row.bindings.length)}）
            </h3>
            <Link to="/servers" className={buttonClass({ variant: "ghost", size: "sm" })}>
              前往服务器
            </Link>
          </div>

          {bindings.failure !== null ? (
            <Notice tone="error" title="发布绑定拉取失败" requestId={bindings.failure.requestId}>
              {bindings.failure.detail}
            </Notice>
          ) : null}

          {bindings.loading ? (
            <p className="text-ink-2">正在取发布绑定……</p>
          ) : bindings.data === null ? null : row.bindings.length === 0 ? (
            <p className="text-ink-2">还没有为这个工程绑定服务器。</p>
          ) : (
            <ul aria-label="本工程绑定清单" className="space-y-2">
              {row.bindings.map((binding) => {
                const health = healthInfo(binding.health);
                const serverLabel =
                  serverNameById.get(binding.serverId) ?? `服务器 ${binding.serverId.slice(0, 8)}`;
                const versionText =
                  binding.deployedVersion !== ""
                    ? binding.deployedVersion
                    : binding.deployedCommit !== ""
                      ? shortReleaseCommit(binding.deployedCommit)
                      : "未发布";

                return (
                  <li
                    key={binding.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border px-3 py-2"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="truncate text-ui font-medium text-foreground">
                        {serverLabel}
                      </span>
                      <span title={healthTitle(binding.health, binding.lastHealthyAt)}>
                        <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
                      </span>
                      {!binding.enabled ? <StatusBadge tone="neutral">已停用</StatusBadge> : null}
                      {binding.enabled && binding.ahead ? (
                        <StatusBadge tone="warn">待发布</StatusBadge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-caption text-ink-3">
                      <InlineCode>{versionText}</InlineCode>
                      {binding.deployedAt !== "" ? (
                        <time
                          dateTime={binding.deployedAt}
                          title={binding.deployedAt}
                          className="font-mono tabular-nums"
                        >
                          {formatLocalTime(binding.deployedAt)}
                        </time>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 2. 数据工单与数据地图 */}
        <section aria-label="本工程数据工单与数据地图" className="space-y-3 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-ui font-medium text-foreground">数据工单与数据地图</h3>
            <div className="flex flex-wrap items-center gap-1">
              <Link
                to="/projects/$projectId/data"
                params={{ projectId }}
                className={buttonClass({ variant: "ghost", size: "sm" })}
              >
                数据工单
              </Link>
              <Link to="/data-map" className={buttonClass({ variant: "ghost", size: "sm" })}>
                数据地图
              </Link>
            </div>
          </div>

          {dataMap.failure !== null ? (
            <Notice tone="error" title="数据地图拉取失败" requestId={dataMap.failure.requestId}>
              {dataMap.failure.detail}
            </Notice>
          ) : null}

          {dataMap.loading ? (
            <p className="text-caption text-ink-3">正在取数据地图……</p>
          ) : row.dataMap !== undefined ? (
            <div className="space-y-1.5 rounded-control bg-fill px-3 py-2.5 text-caption">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-ink-2">{authorityLine(row.dataMap)}</span>
                {row.dataWarnings.total > 0 ? (
                  <StatusBadge tone="warn">数据告警 {String(row.dataWarnings.total)}</StatusBadge>
                ) : (
                  <StatusBadge tone="ok">数据正常</StatusBadge>
                )}
              </div>
              {row.dataWarnings.reasons.length > 0 ? (
                <ul className="list-disc space-y-0.5 pl-4 text-warning">
                  {row.dataWarnings.reasons.slice(0, MAX_WARNING_REASONS).map((reason) => (
                    <li key={reason} className="break-words">
                      {reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : dataMap.data !== null ? (
            <p className="text-caption text-ink-3">数据地图中暂无该工程落点。</p>
          ) : null}

          {dataJobs.failure !== null ? (
            <Notice tone="error" title="数据工单拉取失败" requestId={dataJobs.failure.requestId}>
              {dataJobs.failure.detail}
            </Notice>
          ) : null}

          {dataJobs.loading ? (
            <p className="text-ink-2">正在取数据工单……</p>
          ) : recentJobs !== null ? (
            recentJobs.length === 0 ? (
              <p className="text-ink-2">最近没有数据工单。</p>
            ) : (
              <ul aria-label="近期数据工单列表" className="space-y-1.5">
                {recentJobs.map((job) => {
                  const status = jobStatusInfo(job.status);
                  return (
                    <li
                      key={job.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                        <span className="text-caption font-medium text-ink-2">
                          {KIND_LABELS[job.kind]}
                        </span>
                        <span className="truncate font-mono text-caption text-foreground">
                          {job.filename !== "" ? job.filename : job.id.slice(0, 8)}
                        </span>
                      </div>
                      <time
                        dateTime={job.createdAt}
                        title={job.createdAt}
                        className="shrink-0 font-mono text-caption tabular-nums text-ink-3"
                      >
                        {formatLocalTime(job.createdAt)}
                      </time>
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}
        </section>

        {/* 3. 近期回执 */}
        <section aria-label="本工程近期回执" className="space-y-3 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-ui font-medium text-foreground">
              近期回执（{String(receipts.length)}）
            </h3>
            <Link to="/receipts" className={buttonClass({ variant: "ghost", size: "sm" })}>
              全部回执
            </Link>
          </div>

          {receiptFailure !== null ? (
            <Notice tone="error" title="回执拉取失败" requestId={receiptFailure.requestId}>
              {receiptFailure.detail}
            </Notice>
          ) : null}

          {!receiptsLoaded && receiptFailure === null ? (
            <p className="text-ink-2">正在取回执……</p>
          ) : receipts.length === 0 ? (
            receiptsLoaded ? (
              <p className="text-ink-2">这个工程还没有回执记录。</p>
            ) : null
          ) : (
            <ul aria-label="本工程回执摘要" className="space-y-2">
              {receipts.map(({ receipt, unread }) => {
                const status = receiptStatusInfo(receipt.status);
                return (
                  <li
                    key={receipt.seq}
                    className={
                      unread
                        ? "space-y-1 rounded-control border border-primary/35 bg-brand-soft px-3 py-2"
                        : "space-y-1 rounded-control border border-border px-3 py-2"
                    }
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                        <span className="text-caption text-ink-3">
                          {receipt.audience === "user" ? "完工报告" : "给平台的"}
                        </span>
                        {unread ? <StatusBadge tone="warn">未读</StatusBadge> : null}
                      </div>
                      <time
                        dateTime={receipt.at}
                        title={receipt.at}
                        className="shrink-0 font-mono text-caption tabular-nums text-ink-3"
                      >
                        {formatLocalTime(receipt.at)}
                      </time>
                    </div>
                    <p className="line-clamp-2 break-words text-ui text-foreground">
                      {receipt.report}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </Panel>
  );
}
