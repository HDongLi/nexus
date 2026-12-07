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
import {
  formatRunSummaryText,
  itemStatusInfo,
  resolveTargetNames,
  runStatusInfo,
  scopeLabel,
  targetKindLabel,
  triggerLabel,
  type BackupItem,
  type BackupNameIndex,
  type BackupRun,
} from "../../lib/backup.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatSize } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useBackupRunDetail } from "../../lib/use-backup.ts";

function BackupItemRow({ item, nameIndex }: { item: BackupItem; nameIndex: BackupNameIndex }) {
  const status = itemStatusInfo(item.status);
  const names = resolveTargetNames(item, nameIndex);
  const ownerLine =
    item.targetKind === "registry"
      ? names.projectName
      : `${names.projectName} · ${names.serverName}`;

  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5 md:flex-row md:items-start md:justify-between md:gap-4">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <InlineCode className="whitespace-normal break-all">{item.declaredPath}</InlineCode>
          <span className="text-caption text-ink-3">{targetKindLabel(item.targetKind)}</span>
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        </div>
        <p className="text-caption text-ink-3">{ownerLine}</p>
        {item.reason !== "" ? (
          <p
            className={
              item.status === "failed" ? "text-caption text-destructive" : "text-caption text-ink-2"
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

function BackupRunDetailBody({ runId, nameIndex }: { runId: string; nameIndex: BackupNameIndex }) {
  const { detail, pending, failure, retry } = useBackupRunDetail(runId, true);

  return (
    <div className="space-y-3 border-t border-border px-4 py-3">
      {failure !== null ? (
        <Notice tone="error" title="运行明细拉取失败" requestId={failure.requestId}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{failure.detail}</span>
            <Button variant="secondary" size="sm" onClick={retry}>
              重试明细
            </Button>
          </div>
        </Notice>
      ) : null}

      {pending ? <p className="text-caption text-ink-2">正在加载本次运行明细……</p> : null}

      {detail !== undefined ? (
        <>
          <DescriptionList className="gap-x-6 gap-y-1.5 text-caption">
            <DescriptionTerm>触发与范围</DescriptionTerm>
            <DescriptionDetail>
              {triggerLabel(detail.run.trigger)} · {scopeLabel(detail.run.scope)}
            </DescriptionDetail>
            <DescriptionTerm>开始时间</DescriptionTerm>
            <DescriptionDetail className="font-mono tabular-nums">
              {formatLocalTime(detail.run.startedAt)}
            </DescriptionDetail>
            <DescriptionTerm>结束时间</DescriptionTerm>
            <DescriptionDetail className="font-mono tabular-nums">
              {detail.run.finishedAt !== "" ? formatLocalTime(detail.run.finishedAt) : "进行中"}
            </DescriptionDetail>
            <DescriptionTerm>产物总大小</DescriptionTerm>
            <DescriptionDetail className="font-mono tabular-nums">
              {formatSize(detail.run.totalBytes)}
            </DescriptionDetail>
          </DescriptionList>

          {detail.items.length === 0 ? (
            <p className="text-caption text-ink-2">
              {detail.run.status === "running" ? "正在执行备份项……" : "本次运行没有逐项明细。"}
            </p>
          ) : (
            <ul
              aria-label="备份运行明细"
              className="divide-y divide-border rounded-control border border-border bg-background"
            >
              {detail.items.map((item) => (
                <BackupItemRow key={item.id} item={item} nameIndex={nameIndex} />
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}

function BackupRunRow({ run, nameIndex }: { run: BackupRun; nameIndex: BackupNameIndex }) {
  const [expanded, setExpanded] = useState(false);
  const badge = runStatusInfo(run.status);
  const summaryText = formatRunSummaryText(run);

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
              {triggerLabel(run.trigger)} · {scopeLabel(run.scope)}
            </span>
          </div>
          <p className="text-caption text-ink-2">{summaryText}</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 md:justify-end">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-caption tabular-nums text-ink-3 md:flex-col md:items-end">
            <time dateTime={run.startedAt}>{formatLocalTime(run.startedAt)}</time>
            {run.totalBytes > 0 ? (
              <span className="text-ink-2">{formatSize(run.totalBytes)}</span>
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

      {expanded ? <BackupRunDetailBody runId={run.id} nameIndex={nameIndex} /> : null}
    </li>
  );
}

/**
 * 最近备份运行历史与可展开逐项明细列表（规格 BK-18；设计 P3「界面设计」，2026-12-07 W2-P3-FE）。
 */
export function BackupRunsList({
  runs,
  pending,
  failure,
  nameIndex,
}: {
  runs: readonly BackupRun[] | undefined;
  pending: boolean;
  failure: Explanation | null;
  nameIndex: BackupNameIndex;
}) {
  return (
    <div className="space-y-2.5 border-t border-border pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui font-medium text-foreground">最近运行历史</h3>
        {runs !== undefined && runs.length > 0 ? (
          <span className="text-caption tabular-nums text-ink-3">
            最近 {String(runs.length)} 次
          </span>
        ) : null}
      </div>

      {failure !== null ? (
        <Notice tone="error" title="备份历史拉取失败" requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      {pending ? <p className="text-ink-2">正在加载运行历史……</p> : null}

      {runs !== undefined && runs.length === 0 ? (
        <p className="text-ui text-ink-2">
          还没有备份运行记录。点击上方「立即备份全部」即可发起首次备份。
        </p>
      ) : null}

      {runs !== undefined && runs.length > 0 ? (
        <ItemList aria-label="最近备份运行历史" className="space-y-2.5">
          {runs.map((run) => (
            <BackupRunRow key={run.id} run={run} nameIndex={nameIndex} />
          ))}
        </ItemList>
      ) : null}
    </div>
  );
}
