import { InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import type { Explanation } from "../../lib/failure.ts";
import {
  causalLayerShortLabel,
  feedbackVerdictBadgeOf,
  severityBadgeOf,
  type LiteratureCaseFeedback,
  type LiteratureEntry,
} from "../../lib/literature.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface CaseTimelineListProps {
  entries: readonly LiteratureEntry[];
  feedbacks: readonly LiteratureCaseFeedback[];
  detailPending: boolean;
  detailFailure: Explanation | null;
}

/**
 * 文献馆案卷不可篡改轨迹时间线与现实反馈标注历史列表（2026-12-12 T-0126 自 case-detail-panel 拆出，单文件 ≤ 125 行）。
 */
export function CaseTimelineList({
  entries,
  feedbacks,
  detailPending,
  detailFailure,
}: CaseTimelineListProps) {
  return (
    <div className="space-y-3">
      {detailFailure !== null ? (
        <Notice
          tone="error"
          title={`轨迹时间线拉取失败：${detailFailure.title}`}
          requestId={detailFailure.requestId}
        >
          {detailFailure.detail}
        </Notice>
      ) : null}

      {detailPending && entries.length === 0 ? (
        <p className="text-ink-2">正在读取不可篡改案卷轨迹……</p>
      ) : null}

      {entries.length > 0 ? (
        <ol aria-label="案卷轨迹时间线" className="space-y-2.5">
          {entries.map((entry) => {
            const entrySev = severityBadgeOf(entry.severity);
            return (
              <li
                key={entry.id}
                className="space-y-1.5 rounded-card border border-border bg-card p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge tone={entrySev.tone}>
                      {causalLayerShortLabel(entry.causalLayer)}
                    </StatusBadge>
                    <InlineCode className="text-caption">{entry.source}</InlineCode>
                    <span className="font-mono text-caption text-ink-3">{entry.eventType}</span>
                    {entry.redacted ? <StatusBadge tone="warn">已脱敏</StatusBadge> : null}
                  </div>
                  <time dateTime={entry.occurredAt} className="font-mono text-caption text-ink-3">
                    {formatLocalTime(entry.occurredAt)}
                  </time>
                </div>
                <p className="break-words font-medium text-foreground">{entry.title}</p>
                {entry.summary.trim() !== "" ? (
                  <p className="break-words text-ink-2">{entry.summary}</p>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}

      {feedbacks.length > 0 ? (
        <div className="space-y-1.5 border-t border-border pt-3">
          <span className="block text-caption font-medium text-ink-3">现实反馈标注留痕</span>
          <ul aria-label="现实反馈历史" className="space-y-1.5">
            {feedbacks.map((fb) => {
              const badge = feedbackVerdictBadgeOf(fb.verdict);
              return (
                <li
                  key={fb.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-fill px-3 py-2"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                    {fb.note !== "" ? (
                      <span className="break-words text-ink-2">{fb.note}</span>
                    ) : null}
                  </div>
                  <time dateTime={fb.createdAt} className="font-mono text-caption text-ink-3">
                    {formatLocalTime(fb.createdAt)}
                  </time>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
