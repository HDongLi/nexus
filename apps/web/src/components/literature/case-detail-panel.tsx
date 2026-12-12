import { Button, InlineCode, Notice, Panel, StatusBadge, TextInput } from "@nexus/ui-kit";
import { useEffect, useState } from "react";
import {
  feedbackVerdictBadgeOf,
  formatBusinessDomainLabel,
  formatIntentPhaseTransition,
  intentGenreBadgeOf,
  resolveCaseBusinessDomains,
  severityBadgeOf,
  taxonomyOriginBadgeOf,
} from "../../lib/literature.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { LiteraturePageModel } from "../../lib/use-literature.ts";
import { CaseObjectChips } from "./case-object-chips.tsx";
import { CaseStalkerTraceCard } from "./case-stalker-trace-card.tsx";
import { CaseTaxonomyCalibrator } from "./case-taxonomy-calibrator.tsx";
import { CaseTimelineList } from "./case-timeline-list.tsx";
import { CaseWhyPanel } from "./case-why-panel.tsx";

export interface CaseDetailPanelProps {
  model: LiteraturePageModel;
}

/**
 * 文献馆右侧案卷详情面板（2026-12-11 T-0122，2026-12-12 T-0126 瘦身拆分并集成三层同心圆详情）：
 * 聚合 OCEL 2.0 可交互多锚点对象标签、两级管理员原位分类校准、内层 8×8 言行步与马尔可夫预测、
 * 现实反馈打标及轨迹时间线 / `/why` 四层因果溯源。
 */
export function CaseDetailPanel({ model }: CaseDetailPanelProps) {
  const caseItem = model.detailCase;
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
  const genreBadge = intentGenreBadgeOf(caseItem.intentGenre);
  const phaseTransition = formatIntentPhaseTransition(caseItem.originIntent, caseItem.intentGenre);
  const domains = resolveCaseBusinessDomains(caseItem);
  const originBadge = taxonomyOriginBadgeOf(caseItem.taxonomyOverridden);
  const verdictBadge = feedbackVerdictBadgeOf(caseItem.feedbackVerdict);
  const projectName =
    caseItem.projectId !== null ? model.projectNames.get(caseItem.projectId) : undefined;
  const busy = model.taggingVerdict !== null;

  return (
    <Panel aria-label="案卷详情">
      <div className="space-y-4">
        <div className="space-y-2.5 border-b border-border pb-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge tone={sev.tone}>{sev.label}</StatusBadge>
            {domains.length > 0 ? (
              domains.map((dom) => (
                <StatusBadge key={dom} tone="neutral">
                  {dom}
                </StatusBadge>
              ))
            ) : (
              <StatusBadge tone="neutral">
                {formatBusinessDomainLabel(caseItem.businessDomain)}
              </StatusBadge>
            )}
            <StatusBadge tone={genreBadge.tone}>{genreBadge.label}</StatusBadge>
            {phaseTransition !== null ? (
              <StatusBadge tone="warn">相变：{phaseTransition}</StatusBadge>
            ) : null}
            <StatusBadge tone={originBadge.tone}>{originBadge.label}</StatusBadge>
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

          <CaseObjectChips
            mode="interactive"
            objects={caseItem.objects}
            projectNames={model.projectNames}
            activeObjectType={model.filter.objectType}
            activeObjectId={model.filter.objectId}
            onSelectObject={model.filterByCaseObject}
          />

          {caseItem.feedbackNote !== null && caseItem.feedbackNote !== "" ? (
            <p className="break-words text-ink-2">最新反馈备注：{caseItem.feedbackNote}</p>
          ) : null}
        </div>

        {model.canCalibrateActiveCase ? (
          <CaseTaxonomyCalibrator
            caseItem={caseItem}
            calibrating={model.calibrating}
            calibrateFailure={model.calibrateFailure}
            calibrateSaved={model.calibrateSaved}
            onCalibrate={model.calibrateCaseTaxonomy}
          />
        ) : null}

        <CaseStalkerTraceCard trace={model.speechActTrace} />

        {model.canTagActiveCase ? (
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
                  aria-busy={model.taggingVerdict === "valid"}
                  onClick={() => void model.tagCaseFeedback("valid", note)}
                >
                  {model.taggingVerdict === "valid" ? "正在标注…" : "标为有效处置"}
                </Button>
                <Button
                  variant={caseItem.feedbackVerdict === "false_positive" ? "default" : "secondary"}
                  size="sm"
                  disabled={busy}
                  aria-busy={model.taggingVerdict === "false_positive"}
                  onClick={() => void model.tagCaseFeedback("false_positive", note)}
                >
                  {model.taggingVerdict === "false_positive" ? "正在标注…" : "标为误报噪音"}
                </Button>
              </div>
            </div>

            {model.tagSavedVerdict !== null ? (
              <Notice tone="success" title="现实反馈标签已记录">
                当前案卷已标记为「{model.tagSavedVerdict === "valid" ? "有效处置" : "误报噪音"}
                」，留痕已同步归档。
              </Notice>
            ) : null}

            {model.tagFailure !== null ? (
              <Notice
                tone="error"
                title={model.tagFailure.title}
                requestId={model.tagFailure.requestId}
              >
                {model.tagFailure.detail}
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
            aria-selected={model.detailTab === "timeline"}
            variant={model.detailTab === "timeline" ? "default" : "secondary"}
            size="sm"
            onClick={() => model.setDetailTab("timeline")}
          >
            轨迹时间线
          </Button>
          <Button
            role="tab"
            aria-selected={model.detailTab === "why"}
            variant={model.detailTab === "why" ? "default" : "secondary"}
            size="sm"
            onClick={() => model.setDetailTab("why")}
          >
            /why 因果溯源
          </Button>
        </div>

        {model.detailTab === "timeline" ? (
          <CaseTimelineList
            entries={model.entries}
            feedbacks={model.feedbacks}
            detailPending={model.detailPending}
            detailFailure={model.detailFailure}
          />
        ) : (
          <CaseWhyPanel why={model.whyData} pending={model.whyPending} failure={model.whyFailure} />
        )}
      </div>
    </Panel>
  );
}
