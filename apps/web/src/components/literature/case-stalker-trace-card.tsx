import { StatusBadge } from "@nexus/ui-kit";
import type { CaseSpeechActTraceView } from "../../lib/literature.ts";

export interface CaseStalkerTraceCardProps {
  trace: CaseSpeechActTraceView;
}

/**
 * 文献馆内层 `8×8` 言行步轨迹链与吸收马尔可夫 N=(I_6-Q)^(-1) 期望剩余步数摘要卡
 * （2026-12-12 T-0126，设计 §5.1，遵循 ADR-0006 决定 6 页面层组合）。
 */
export function CaseStalkerTraceCard({ trace }: CaseStalkerTraceCardProps) {
  const { prediction } = trace;

  return (
    <div
      role="region"
      aria-label="言行步轨迹与马尔可夫预测"
      className="space-y-2.5 rounded-control border border-border bg-fill p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-foreground">言行步轨迹与马尔可夫预测</h3>
        {trace.currentStateLabel !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={trace.currentStateTone}>
              当前态：{trace.currentStateLabel}
            </StatusBadge>
            <span className="font-mono text-caption text-ink-3">
              连问 k={String(trace.queryStreak)}/2 · 跳数 h={String(trace.hopCount)}
            </span>
          </div>
        ) : null}
      </div>

      {trace.steps.length > 0 ? (
        <ol
          aria-label="案卷言行步跃迁链"
          className="flex flex-wrap items-center gap-1.5 text-caption"
        >
          <li className="rounded-control border border-border bg-card px-2 py-0.5 text-ink-3">
            {trace.initialOriginLabel}
          </li>
          {trace.steps.map((step) => (
            <li key={step.id} className="inline-flex flex-wrap items-center gap-1.5">
              <span aria-hidden="true" className="text-ink-3">
                →
              </span>
              <span className="rounded-control border border-border bg-card px-2 py-0.5 font-medium text-foreground">
                {step.stateLabel} ({step.directionSymbol})
              </span>
            </li>
          ))}
        </ol>
      ) : null}

      {prediction.kind === "transient_ready" ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui">
          <span className="font-medium text-foreground">
            期望剩余 {prediction.expectedRemainingSteps} 步
          </span>
          <span className="text-ink-2">按期办结率 {prediction.declareRate}</span>
          <span className="text-ink-2">超期违约率 {prediction.expiredRate}</span>
          <span className="font-mono text-caption text-ink-3">
            实证样本 {String(prediction.sampleSize)} 步
          </span>
        </div>
      ) : null}

      {prediction.kind === "declared_closed" ? (
        <div className="space-y-1">
          <p className="font-medium text-foreground">{prediction.summary}</p>
          {prediction.baselineComparison !== null ? (
            <p className="text-caption text-ink-2">{prediction.baselineComparison}</p>
          ) : null}
        </div>
      ) : null}

      {prediction.kind === "expired_boundary" ? (
        <p className="font-medium text-foreground">{prediction.summary}</p>
      ) : null}

      {prediction.kind === "transient_accumulating" || prediction.kind === "no_trace" ? (
        <p className="text-ink-2">{prediction.hint}</p>
      ) : null}
    </div>
  );
}
