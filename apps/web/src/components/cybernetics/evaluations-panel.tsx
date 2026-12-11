import { InlineCode, Notice, Panel, SelectInput, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { Activity, ArrowUpRight } from "lucide-react";
import {
  EVALUATION_VERDICT_OPTIONS,
  evaluationVerdictBadgeOf,
  type CyberneticsEvaluation,
  type CyberneticsEvaluationVerdict,
} from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface EvaluationsPanelProps {
  evaluations: readonly CyberneticsEvaluation[] | undefined;
  verdictFilter: "" | CyberneticsEvaluationVerdict;
  onVerdictFilterChange: (next: "" | CyberneticsEvaluationVerdict) => void;
  pending: boolean;
  failure: Explanation | null;
}

/**
 * 控制芯核第三区：三道防循环硬熔断与自动派单透明审计流（2026-12-11 T-0122，设计 3B §4.1 & §5.2）。
 * 支持按判定结论筛选自动派单、整机仅告警、冷却窗折叠、跳数超限与在途互斥拦截记录。
 */
export function EvaluationsPanel({
  evaluations,
  verdictFilter,
  onVerdictFilterChange,
  pending,
  failure,
}: EvaluationsPanelProps) {
  return (
    <Panel
      title="三道熔断与自动派单透明审计流"
      icon={<Activity />}
      aria-label="三道熔断与自动派单透明审计流"
    >
      <div className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <p className="text-ink-2">
            每一次自动唤醒隔离沙盒与每一次被冷却窗、因果跳数或在途互斥挡下的重复风暴均留痕于此。
          </p>
          <div className="w-full sm:w-64 sm:shrink-0">
            <SelectInput
              label="判定结论筛选"
              value={verdictFilter}
              onChange={(e) =>
                onVerdictFilterChange(e.target.value as "" | CyberneticsEvaluationVerdict)
              }
            >
              {EVALUATION_VERDICT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </SelectInput>
          </div>
        </div>

        {failure !== null ? (
          <Notice
            tone="error"
            title={`审计流拉取失败：${failure.title}`}
            requestId={failure.requestId}
          >
            {failure.detail}
          </Notice>
        ) : null}

        {pending && evaluations === undefined ? (
          <p className="text-ink-2">正在加载熔断与自动派单审计记录……</p>
        ) : null}

        {evaluations !== undefined && evaluations.length === 0 ? (
          <p className="py-4 text-center text-ink-2">当前筛选条件下暂无规则判定或熔断审计记录。</p>
        ) : null}

        {evaluations !== undefined && evaluations.length > 0 ? (
          <ul aria-label="熔断与派单审计清单" className="space-y-2.5">
            {evaluations.map((ev) => {
              const badge = evaluationVerdictBadgeOf(ev.verdict);
              return (
                <li
                  key={ev.id}
                  className="space-y-1.5 rounded-card border border-border bg-card p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                      <InlineCode className="text-caption">
                        {ev.ruleId} v{String(ev.ruleVersion)}
                      </InlineCode>
                      <span className="font-mono text-caption text-ink-3">
                        跳数 hop={String(ev.causalHop)}
                      </span>
                    </div>
                    <time dateTime={ev.createdAt} className="font-mono text-caption text-ink-3">
                      {formatLocalTime(ev.createdAt)}
                    </time>
                  </div>

                  <p className="break-words text-foreground">{ev.detail}</p>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-ink-3">
                      <InlineCode className="max-w-full whitespace-normal break-all text-caption">
                        指纹 {ev.fingerprint}
                      </InlineCode>
                      {ev.hostNode !== null ? <span>节点 {ev.hostNode}</span> : null}
                    </div>
                    <Link
                      to="/literature"
                      search={{ q: ev.caseKey, tab: "why" }}
                      className={buttonClass({ variant: "ghost", size: "sm" })}
                    >
                      <ArrowUpRight />
                      溯源案卷
                    </Link>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </Panel>
  );
}
