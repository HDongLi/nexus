import {
  Button,
  DescriptionDetail,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
  ItemList,
  Notice,
  StatusBadge,
} from "@nexus/ui-kit";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { resolveTargetNames, type BackupNameIndex } from "../../lib/backup.ts";
import {
  drItemStatusInfo,
  drRunStatusInfo,
  drTargetKindLabel,
  formatDrRunSummaryText,
  type DrItem,
  type DrRun,
} from "../../lib/dr-extension.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatSize } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useDrRunDetail } from "../../lib/use-dr-extension.ts";

function DrItemRow({ item, nameIndex }: { item: DrItem; nameIndex: BackupNameIndex }) {
  const status = drItemStatusInfo(item.status);
  const names = resolveTargetNames(item, nameIndex);

  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5 md:flex-row md:items-start md:justify-between md:gap-4">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <InlineCode className="whitespace-normal break-all">{item.declaredPath}</InlineCode>
          <span className="text-caption text-ink-3">{drTargetKindLabel(item.targetKind)}</span>
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        </div>
        <p className="break-words text-caption text-ink-3">
          {names.projectName} · {names.serverName}
        </p>
        <p className="break-all font-mono text-caption text-ink-3">{item.fileName}</p>
        {item.reason !== "" ? (
          <p
            className={
              item.status === "failed"
                ? "break-words text-caption text-destructive"
                : "break-words text-caption text-ink-2"
            }
          >
            {item.reason}
          </p>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 font-mono text-caption tabular-nums text-ink-2 md:flex-col md:items-end md:text-right">
        <span>{item.sizeBytes > 0 ? formatSize(item.sizeBytes) : "—"}</span>
        <time dateTime={item.finishedAt} className="text-ink-3">
          {formatLocalTime(item.finishedAt)}
        </time>
      </div>
    </li>
  );
}

function DrRunDetailBody({ runId, nameIndex }: { runId: string; nameIndex: BackupNameIndex }) {
  const { detail, pending, failure, retry } = useDrRunDetail(runId, true);

  return (
    <div className="space-y-3 border-t border-border px-4 py-3">
      {failure !== null ? (
        <Notice tone="error" title="推送明细拉取失败" requestId={failure.requestId}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{failure.detail}</span>
            <Button variant="secondary" size="sm" onClick={retry}>
              重试明细
            </Button>
          </div>
        </Notice>
      ) : null}

      {pending ? <p className="text-caption text-ink-2">正在加载本次推送明细……</p> : null}

      {detail !== undefined ? (
        <>
          <DescriptionList className="gap-x-6 gap-y-1.5 text-caption">
            <DescriptionTerm>推送方式</DescriptionTerm>
            <DescriptionDetail>
              手动{detail.run.force ? " · 强制重传" : ""} · {detail.run.provider}
            </DescriptionDetail>
            <DescriptionTerm>开始时间</DescriptionTerm>
            <DescriptionDetail className="font-mono tabular-nums">
              {formatLocalTime(detail.run.startedAt)}
            </DescriptionDetail>
            <DescriptionTerm>结束时间</DescriptionTerm>
            <DescriptionDetail className="font-mono tabular-nums">
              {detail.run.finishedAt !== "" ? formatLocalTime(detail.run.finishedAt) : "进行中"}
            </DescriptionDetail>
            <DescriptionTerm>进度与体积</DescriptionTerm>
            <DescriptionDetail className="font-mono tabular-nums">
              {String(detail.run.completedItems)} / {String(detail.run.totalItems)} 项 ·{" "}
              {formatSize(detail.run.uploadedBytes)} / {formatSize(detail.run.totalBytes)}
            </DescriptionDetail>
          </DescriptionList>

          {detail.items.length === 0 ? (
            <p className="text-caption text-ink-2">
              {detail.run.status === "running" ? "正在执行推送项……" : "本次推送没有逐项明细。"}
            </p>
          ) : (
            <ul
              aria-label="异地容灾推送明细"
              className="divide-y divide-border rounded-control border border-border bg-background"
            >
              {detail.items.map((item) => (
                <DrItemRow key={item.id} item={item} nameIndex={nameIndex} />
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}

function DrRunRow({ run, nameIndex }: { run: DrRun; nameIndex: BackupNameIndex }) {
  const [expanded, setExpanded] = useState(false);
  const badge = drRunStatusInfo(run.status);
  const summaryText = formatDrRunSummaryText(run);

  return (
    <li className="rounded-card border border-border bg-card">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full flex-col gap-2 rounded-card px-4 py-3 text-left transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:flex-row md:items-center md:justify-between md:gap-4"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            <span className="text-ui font-medium text-foreground">
              手动推云{run.force ? " · 强制重传" : ""}
            </span>
            <span className="text-caption text-ink-3">{run.provider}</span>
          </div>
          <p className="break-words text-caption text-ink-2">{summaryText}</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 md:justify-end">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-caption tabular-nums text-ink-3 md:flex-col md:items-end">
            <time dateTime={run.startedAt}>{formatLocalTime(run.startedAt)}</time>
            {run.totalBytes > 0 ? (
              <span className="text-ink-2">
                {formatSize(run.uploadedBytes)} / {formatSize(run.totalBytes)}
              </span>
            ) : null}
          </div>
          <span className="inline-flex items-center gap-1 text-caption text-ink-3">
            <span>{expanded ? "收起明细" : "查看明细"}</span>
            {expanded ? (
              <ChevronUp aria-hidden="true" className="size-4 shrink-0" />
            ) : (
              <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
            )}
          </span>
        </div>
      </button>

      {expanded ? <DrRunDetailBody runId={run.id} nameIndex={nameIndex} /> : null}
    </li>
  );
}

/**
 * 异地容灾最近推送历史与按需展开逐项明细列表（规格 DR-19；设计 P6 §4.2，2026-12-07 W5-P6-FE）。
 */
export function DrRunsList({
  runs,
  pending,
  failure,
  nameIndex,
}: {
  runs: readonly DrRun[] | undefined;
  pending: boolean;
  failure: Explanation | null;
  nameIndex: BackupNameIndex;
}) {
  return (
    <div className="space-y-2.5 border-t border-border pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui font-medium text-foreground">最近推送历史</h3>
        {runs !== undefined && runs.length > 0 ? (
          <span className="text-caption tabular-nums text-ink-3">
            最近 {String(runs.length)} 次
          </span>
        ) : null}
      </div>

      {failure !== null ? (
        <Notice tone="error" title="推送历史拉取失败" requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      {pending ? <p className="text-ink-2">正在加载推送历史……</p> : null}

      {runs !== undefined && runs.length === 0 ? (
        <p className="text-ui text-ink-2">
          还没有异地容灾推送记录。点击上方「手动推云」即可发起首次推送。
        </p>
      ) : null}

      {runs !== undefined && runs.length > 0 ? (
        <ItemList aria-label="最近异地容灾推送历史" className="space-y-2.5">
          {runs.map((run) => (
            <DrRunRow key={run.id} run={run} nameIndex={nameIndex} />
          ))}
        </ItemList>
      ) : null}
    </div>
  );
}
