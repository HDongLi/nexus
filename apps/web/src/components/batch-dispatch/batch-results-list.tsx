import { ItemAvatar, ItemList, ItemMain, Notice, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import {
  batchItemRedactedCount,
  batchOutcomeInfo,
  batchSummaryLine,
  batchSummaryTitle,
  batchSummaryTone,
  projectLabelOf,
  type BatchDispatchResponse,
} from "../../lib/batch-dispatch.ts";
import type { Project } from "../../lib/projects.ts";
import { PRIORITY_LABELS, inspectionHitsLine } from "../../lib/queue.ts";

export interface BatchResultsListProps {
  response: BatchDispatchResponse;
  projectMap: ReadonlyMap<string, Project>;
  onNavigate?: () => void;
}

/**
 * 批量派单逐项结果回报视图（BD-13，2026-12-07）：
 * 顶部以 Notice 汇总 5 项计数，下方 ItemList 按响应原序逐工程渲染状态徽章、脱敏或拦截/失败说明，
 * 并为已入队/已判重工程提供直达 `/projects/$projectId/queue` 的快捷链接。
 */
export function BatchResultsList({ response, projectMap, onNavigate }: BatchResultsListProps) {
  const tone = batchSummaryTone(response.summary);

  return (
    <div className="space-y-4">
      <Notice tone={tone} title={batchSummaryTitle(response.summary)}>
        <p className="tabular-nums">{batchSummaryLine(response.summary)}</p>
        <p className="mt-1 text-caption text-ink-3">
          优先级：{PRIORITY_LABELS[response.priority]}
          {response.dedupeKey !== "" ? (
            <>
              {" · 判重键："}
              <span className="font-mono break-all">{response.dedupeKey}</span>
            </>
          ) : null}
        </p>
      </Notice>

      <div className="max-h-72 overflow-y-auto">
        <ItemList aria-label="批量派单结果" className="space-y-2">
          {response.results.map((item, index) => {
            const label = projectLabelOf(item.projectId, projectMap);
            const status = batchOutcomeInfo(item.outcome);
            const redacted = batchItemRedactedCount(item);
            const hasQueueLink = item.outcome === "created" || item.outcome === "deduplicated";

            return (
              <li
                key={`${String(index)}-${item.projectId}`}
                className="space-y-1.5 rounded-control border border-border px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <ItemAvatar letter={label.letter} />
                    <ItemMain
                      title={label.name}
                      subtitle={
                        label.slug !== null ? (
                          <span className="font-mono">{label.slug}</span>
                        ) : undefined
                      }
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                    {hasQueueLink ? (
                      <Link
                        to="/projects/$projectId/queue"
                        params={{ projectId: item.projectId }}
                        onClick={onNavigate}
                        className={buttonClass({ variant: "ghost", size: "sm" })}
                      >
                        查看队列
                      </Link>
                    ) : null}
                  </div>
                </div>

                {redacted !== null ? (
                  <p className="text-caption text-ink-2">已脱敏 {String(redacted)} 项</p>
                ) : null}

                {item.outcome === "blocked" ? (
                  <p className="break-words text-caption text-ink-2">
                    {item.message}
                    {item.hits.length > 0 ? `（命中：${inspectionHitsLine(item.hits)}）` : ""}
                  </p>
                ) : null}

                {item.outcome === "not_found" || item.outcome === "failed" ? (
                  <p className="break-words text-caption text-ink-2">{item.message}</p>
                ) : null}
              </li>
            );
          })}
        </ItemList>
      </div>
    </div>
  );
}
