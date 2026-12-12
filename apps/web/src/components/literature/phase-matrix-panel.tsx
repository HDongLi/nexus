import { Button, Panel, StatusBadge } from "@nexus/ui-kit";
import { ChevronDown, ChevronRight, Grid3x3 } from "lucide-react";
import { useState } from "react";
import { intentGenreBadgeOf, type LiteraturePhaseMatrix } from "../../lib/literature.ts";

export interface PhaseMatrixPanelProps {
  phaseMatrix: LiteraturePhaseMatrix | undefined;
  totalCases: number;
}

/**
 * 文献馆可折叠 5×5 实证意图相变矩阵面板（2026-12-12 T-0138，设计 §4.2 & §6.2）。
 * 行代表建卷首帧永久锁定的立项初态 `originIntent`，列代表当前演化后的 `intentGenre`，
 * 非对角线高亮展示跨态升格频次与行归一化条件转化概率。
 */
export function PhaseMatrixPanel({ phaseMatrix, totalCases }: PhaseMatrixPanelProps) {
  const [expanded, setExpanded] = useState(false);

  const escalated = phaseMatrix?.escalatedCases ?? 0;

  return (
    <Panel
      title="5×5 实证意图相变矩阵"
      icon={<Grid3x3 />}
      aria-label="5×5 实证意图相变矩阵"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={escalated > 0 ? "warn" : "neutral"}>
            跨态升格 {String(escalated)} 卷
          </StatusBadge>
          <StatusBadge tone="neutral">总案卷 {String(totalCases)}</StatusBadge>
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronDown /> : <ChevronRight />}
            {expanded ? "收起相变矩阵" : "展开相变矩阵"}
          </Button>
        </div>
      }
    >
      {!expanded ? (
        <p className="text-ink-2">
          基于建卷首帧锁定的立项初态（originIntent）与当前演化题材（intentGenre）统计 5×5
          条件相变概率，展开即可查看完整热力表。
        </p>
      ) : phaseMatrix === undefined ? (
        <p className="text-ink-2">正在聚合可见工程范围的 5×5 实证意图相变矩阵……</p>
      ) : (
        <div className="space-y-2.5">
          <p className="text-caption text-ink-2">
            行：立项初态（originIntent）；列：当前题材（intentGenre）。单元格展示案卷数与行条件概率
            P(当前 | 初态)；非对角线高亮表示发生过意图相变升格。
          </p>
          <div className="overflow-x-auto">
            <table aria-label="5×5 意图相变概率表" className="w-full border-collapse text-caption">
              <thead>
                <tr className="border-b border-border bg-fill">
                  <th className="px-2.5 py-2 text-left font-medium text-ink-3">初态 \ 当前</th>
                  {phaseMatrix.genres.map((genre) => (
                    <th key={genre} className="px-2.5 py-2 text-center font-medium text-foreground">
                      {intentGenreBadgeOf(genre).label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {phaseMatrix.genres.map((rowGenre, rIdx) => {
                  const countsRow = phaseMatrix.counts5x5[rIdx] ?? [];
                  const probsRow = phaseMatrix.probabilities5x5[rIdx] ?? [];
                  return (
                    <tr key={rowGenre} className="border-b border-border last:border-b-0">
                      <th className="bg-fill px-2.5 py-2 text-left font-medium text-foreground">
                        {intentGenreBadgeOf(rowGenre).label}
                      </th>
                      {phaseMatrix.genres.map((colGenre, cIdx) => {
                        const count = countsRow[cIdx] ?? 0;
                        const prob = probsRow[cIdx] ?? 0;
                        const isTransition = rIdx !== cIdx && count > 0;
                        const isDiagonalHit = rIdx === cIdx && count > 0;
                        const cellCls = isTransition
                          ? "border-l border-border bg-brand-soft px-2.5 py-2 text-center font-mono font-medium text-primary"
                          : isDiagonalHit
                            ? "border-l border-border bg-fill px-2.5 py-2 text-center font-mono text-foreground"
                            : "border-l border-border px-2.5 py-2 text-center font-mono text-ink-3";
                        return (
                          <td key={colGenre} className={cellCls}>
                            <div>{String(count)}</div>
                            <div className="text-caption">{`${(prob * 100).toFixed(1)}%`}</div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Panel>
  );
}
