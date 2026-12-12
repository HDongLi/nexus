import { Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Activity } from "lucide-react";
import type { Explanation } from "../../lib/failure.ts";
import {
  summarizeMarkovMetrics,
  type StalkerBreachCounts,
  type StalkerMarkovMetrics,
} from "../../lib/stalker.ts";

export interface MarkovSummaryBarProps {
  metrics: StalkerMarkovMetrics | undefined;
  breachCounts?: StalkerBreachCounts | undefined;
  pending: boolean;
  failure: Explanation | null;
}

/**
 * 吸收马尔可夫实证可预测性摘要栏（2026-12-11 T-0122，2026-12-12 T-0138 增补道义违约二分统计）。
 * 基于 6×6 基本矩阵 N = (I - Q)^(-1) 展示六瞬态期望剩余结案步数与按期办结率/超期违约率；
 * 样本不足或奇异矩阵时安全展示轨迹样本积累提示，绝不输出 NaN。
 */
export function MarkovSummaryBar({
  metrics,
  breachCounts,
  pending,
  failure,
}: MarkovSummaryBarProps) {
  const summary = metrics === undefined ? null : summarizeMarkovMetrics(metrics);

  return (
    <Panel
      title="吸收马尔可夫实证可预测性基线"
      icon={<Activity />}
      aria-label="吸收马尔可夫实证可预测性基线"
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          {breachCounts !== undefined ? (
            <>
              <StatusBadge tone={breachCounts.unacceptedTimeoutCount > 0 ? "fail" : "neutral"}>
                未接单超时 {String(breachCounts.unacceptedTimeoutCount)}
              </StatusBadge>
              <StatusBadge tone={breachCounts.pledgeBreachCount > 0 ? "fail" : "neutral"}>
                承诺后违约 {String(breachCounts.pledgeBreachCount)}
              </StatusBadge>
            </>
          ) : null}
          {summary !== null ? (
            <StatusBadge tone={summary.computable ? "ok" : "neutral"}>
              {summary.computable ? `实证样本 ${String(summary.sampleSize)} 步` : "轨迹样本积累中"}
            </StatusBadge>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3">
        {failure !== null ? (
          <Notice
            tone="error"
            title={`马尔可夫统计拉取失败：${failure.title}`}
            requestId={failure.requestId}
          >
            {failure.detail}
          </Notice>
        ) : null}

        {pending && summary === null ? (
          <p className="text-ink-2">正在计算 8×8 言行步转移矩阵与吸收马尔可夫指标……</p>
        ) : null}

        {summary !== null && !summary.computable ? (
          <p className="text-ink-2">{summary.hint}</p>
        ) : null}

        {summary !== null && summary.computable ? (
          <>
            <p className="text-ink-2">
              基于当前可见范围已观测的 {String(summary.sampleSize)}{" "}
              步跨态言行步转移，推算各在途状态抵达宣告办结或首次超期违约的期望剩余步数与吸收概率。
            </p>
            <ul
              aria-label="六瞬态马尔可夫预测卡片"
              className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6"
            >
              {summary.cards.map((card) => (
                <li
                  key={card.state}
                  className="min-w-0 space-y-1.5 rounded-control border border-border bg-fill p-3"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-medium text-foreground">{card.label}</span>
                    <span className="font-mono text-caption text-ink-3">
                      n={String(card.observedSamples)}
                    </span>
                  </div>
                  <div className="space-y-0.5 text-caption">
                    <div className="flex items-baseline justify-between gap-1">
                      <span className="text-ink-3">期望剩余</span>
                      <span className="font-mono font-medium text-foreground">
                        {card.expectedSteps}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-1">
                      <span className="text-ink-3">按期办结</span>
                      <span className="font-mono text-success">{card.declareRate}</span>
                    </div>
                    <div className="flex items-baseline justify-between gap-1">
                      <span className="text-ink-3">超期违约</span>
                      <span className="font-mono text-ink-2">{card.expiredRate}</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </Panel>
  );
}
