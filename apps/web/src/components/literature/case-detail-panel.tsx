import { Button, InlineCode, Notice, Panel, StatusBadge, TextInput } from "@nexus/ui-kit";
import { useEffect, useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  causalLayerShortLabel,
  feedbackVerdictBadgeOf,
  severityBadgeOf,
  type FeedbackVerdict,
  type LiteratureCase,
  type LiteratureCaseFeedback,
  type LiteratureCaseWhy,
  type LiteratureDetailTab,
  type LiteratureEntry,
} from "../../lib/literature.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { CaseWhyPanel } from "./case-why-panel.tsx";

export interface CaseDetailPanelProps {
  caseItem: LiteratureCase | undefined;
  projectName: string | undefined;
  entries: readonly LiteratureEntry[];
  feedbacks: readonly LiteratureCaseFeedback[];
  detailPending: boolean;
  detailFailure: Explanation | null;
  detailTab: LiteratureDetailTab;
  onTabChange: (tab: LiteratureDetailTab) => void;
  whyData: LiteratureCaseWhy | undefined;
  whyPending: boolean;
  whyFailure: Explanation | null;
  canTagFeedback: boolean;
  taggingVerdict: FeedbackVerdict | null;
  tagFailure: Explanation | null;
  tagSavedVerdict: FeedbackVerdict | null;
  onTagFeedback: (verdict: FeedbackVerdict, note: string) => Promise<boolean>;
}

/**
 * 文献馆右侧案卷详情、轨迹时间线、`/why` 四层因果溯源与现实反馈打标面板（2026-12-11 T-0122，设计 3B §5.2）。
 */
export function CaseDetailPanel({
  caseItem,
  projectName,
  entries,
  feedbacks,
  detailPending,
  detailFailure,
  detailTab,
  onTabChange,
  whyData,
  whyPending,
  whyFailure,
  canTagFeedback,
  taggingVerdict,
  tagFailure,
  tagSavedVerdict,
  onTagFeedback,
}: CaseDetailPanelProps) {
  const [note, setNote] = useState("");

  useEffect(() => {
    setNote(caseItem?.feedbackNote ?? "");
  }, [caseItem?.id, caseItem?.feedbackNote]);

  if (caseItem === undefined) {
    return (
      <Panel aria-label="案卷详情">
        <p className="py-8 text-center text-ink-2">
          从左侧清单选择一卷案卷，查看不可篡改轨迹与因果溯源。
        </p>
      </Panel>
    );
  }

  const sev = severityBadgeOf(caseItem.severity);
  const verdictBadge = feedbackVerdictBadgeOf(caseItem.feedbackVerdict);
  const busy = taggingVerdict !== null;

  return (
    <Panel aria-label="案卷详情">
      <div className="space-y-4">
        <div className="space-y-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={sev.tone}>{sev.label}</StatusBadge>
            <StatusBadge tone={verdictBadge.tone}>{verdictBadge.label}</StatusBadge>
            <InlineCode className="max-w-full whitespace-normal break-all text-caption">
              {caseItem.caseKey}
            </InlineCode>
            {projectName !== undefined ? (
              <span className="text-caption font-medium text-ink-2">{projectName}</span>
            ) : null}
            {caseItem.hostNode !== null ? (
              <span className="text-caption text-ink-3">节点 {caseItem.hostNode}</span>
            ) : null}
          </div>

          <h2 className="break-words text-body font-semibold text-foreground">{caseItem.title}</h2>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
            <span>主来源 {caseItem.primarySource}</span>
            <span>共 {String(caseItem.entryCount)} 条记录</span>
            <span>开卷 {formatLocalTime(caseItem.openedAt)}</span>
            <span>最近活跃 {formatLocalTime(caseItem.lastActivityAt)}</span>
          </div>

          {caseItem.feedbackNote !== null && caseItem.feedbackNote !== "" ? (
            <p className="break-words text-ink-2">最新反馈备注：{caseItem.feedbackNote}</p>
          ) : null}
        </div>

        {canTagFeedback ? (
          <div
            role="region"
            aria-label="现实反馈打标"
            className="space-y-3 rounded-control border border-border bg-fill p-3.5"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:items-end">
              <div className="sm:col-span-2">
                <TextInput
                  label="现实反馈备注"
                  placeholder="可选填写核实结论说明…"
                  autoComplete="off"
                  disabled={busy}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={caseItem.feedbackVerdict === "valid" ? "default" : "secondary"}
                  size="sm"
                  disabled={busy}
                  aria-busy={taggingVerdict === "valid"}
                  onClick={() => void onTagFeedback("valid", note)}
                >
                  {taggingVerdict === "valid" ? "正在标注…" : "标为有效处置"}
                </Button>
                <Button
                  variant={caseItem.feedbackVerdict === "false_positive" ? "default" : "secondary"}
                  size="sm"
                  disabled={busy}
                  aria-busy={taggingVerdict === "false_positive"}
                  onClick={() => void onTagFeedback("false_positive", note)}
                >
                  {taggingVerdict === "false_positive" ? "正在标注…" : "标为误报噪音"}
                </Button>
              </div>
            </div>

            {tagSavedVerdict !== null ? (
              <Notice tone="success" title="现实反馈标签已记录">
                当前案卷已标记为「{tagSavedVerdict === "valid" ? "有效处置" : "误报噪音"}
                」，留痕已同步归档。
              </Notice>
            ) : null}

            {tagFailure !== null ? (
              <Notice tone="error" title={tagFailure.title} requestId={tagFailure.requestId}>
                {tagFailure.detail}
              </Notice>
            ) : null}
          </div>
        ) : null}

        <div
          role="tablist"
          aria-label="案卷证据视图切换"
          className="flex flex-wrap items-center gap-2"
        >
          <Button
            role="tab"
            aria-selected={detailTab === "timeline"}
            variant={detailTab === "timeline" ? "default" : "secondary"}
            size="sm"
            onClick={() => onTabChange("timeline")}
          >
            轨迹时间线
          </Button>
          <Button
            role="tab"
            aria-selected={detailTab === "why"}
            variant={detailTab === "why" ? "default" : "secondary"}
            size="sm"
            onClick={() => onTabChange("why")}
          >
            /why 因果溯源
          </Button>
        </div>

        {detailTab === "timeline" ? (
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
                          <span className="font-mono text-caption text-ink-3">
                            {entry.eventType}
                          </span>
                          {entry.redacted ? <StatusBadge tone="warn">已脱敏</StatusBadge> : null}
                        </div>
                        <time
                          dateTime={entry.occurredAt}
                          className="font-mono text-caption text-ink-3"
                        >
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
        ) : (
          <CaseWhyPanel why={whyData} pending={whyPending} failure={whyFailure} />
        )}
      </div>
    </Panel>
  );
}
