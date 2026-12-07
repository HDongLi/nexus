import {
  Button,
  InlineCode,
  ItemList,
  Notice,
  Panel,
  SelectInput,
  StatusBadge,
} from "@nexus/ui-kit";
import { BarChart3 } from "lucide-react";
import {
  SUGGESTED_CAPABILITIES,
  USAGE_DAY_OPTIONS,
  buildUsageMatrix,
  formatTokenCount,
  recordStatusTone,
  usageSourceLabel,
  type AiGatewayRoute,
  type UsageDaysOption,
} from "../../lib/ai-gateway.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { AiGatewayAppsUsageModel } from "../../lib/use-ai-gateway.ts";

export interface UsageSectionProps {
  appsUsage: AiGatewayAppsUsageModel;
  routes: readonly AiGatewayRoute[];
}

/**
 * 用量汇总、应用×日矩阵与游标翻页近期明细（规格 GW-49、GW-50、GW-53、GW-55，2026-12-07 W2-P5-FE）。
 * 矩阵表外层包 overflow-x-auto，确保 430px 窄屏无整页水平溢出。
 */
export function UsageSection({ appsUsage, routes }: UsageSectionProps) {
  const { filters, setFilters, usage, records } = appsUsage;
  const matrix = usage !== undefined ? buildUsageMatrix(usage) : null;

  const appOptions = Array.from(
    new Set([
      ...(appsUsage.apps?.map((a) => a.appSlug) ?? []),
      ...(matrix?.rows.map((r) => r.appSlug) ?? []),
    ]),
  ).sort();
  const capOptions = Array.from(
    new Set([...SUGGESTED_CAPABILITIES, ...routes.map((r) => r.capability)]),
  ).sort();

  const setDays = (days: UsageDaysOption): void => setFilters((prev) => ({ ...prev, days }));

  return (
    <Panel title="用量汇总与近期明细" icon={<BarChart3 />} aria-label="AI 网关用量统计">
      <div className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="统计周期">
            {USAGE_DAY_OPTIONS.map((d) => (
              <Button
                key={d}
                size="sm"
                variant={filters.days === d ? "default" : "secondary"}
                aria-pressed={filters.days === d}
                onClick={() => setDays(d)}
              >
                近 {String(d)} 天
              </Button>
            ))}
          </div>

          <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-3 md:w-auto">
            <SelectInput
              label="按应用筛选"
              value={filters.appSlug}
              onChange={(e) => setFilters((prev) => ({ ...prev, appSlug: e.target.value }))}
            >
              <option value="">全部应用</option>
              {appOptions.map((slug) => (
                <option key={slug} value={slug}>
                  {slug}
                </option>
              ))}
            </SelectInput>
            <SelectInput
              label="按能力筛选"
              value={filters.capability}
              onChange={(e) => setFilters((prev) => ({ ...prev, capability: e.target.value }))}
            >
              <option value="">全部能力</option>
              {capOptions.map((cap) => (
                <option key={cap} value={cap}>
                  {cap}
                </option>
              ))}
            </SelectInput>
            <SelectInput
              label="明细结果"
              value={filters.outcome}
              onChange={(e) =>
                setFilters((prev) => ({
                  ...prev,
                  outcome: e.target.value as "" | "ok" | "error",
                }))
              }
            >
              <option value="">全部结果</option>
              <option value="ok">成功（2xx）</option>
              <option value="error">失败（非 2xx）</option>
            </SelectInput>
          </div>
        </div>

        {appsUsage.usageFailure !== null ? (
          <Notice
            tone="error"
            title={`用量汇总拉取失败：${appsUsage.usageFailure.explanation.title}`}
            requestId={appsUsage.usageFailure.requestId}
          >
            {appsUsage.usageFailure.explanation.detail}
          </Notice>
        ) : null}

        {usage === undefined ? (
          appsUsage.usagePending ? (
            <p className="text-ui text-ink-2">正在加载用量汇总……</p>
          ) : null
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-5" aria-label="用量指标汇总">
              {[
                ["总调用", formatTokenCount(usage.summary.totalCalls)],
                ["失败调用", formatTokenCount(usage.summary.errorCalls)],
                ["输入令牌", formatTokenCount(usage.summary.promptTokens)],
                ["输出令牌", formatTokenCount(usage.summary.completionTokens)],
                ["总令牌", formatTokenCount(usage.summary.totalTokens)],
              ].map(([label, val]) => (
                <div
                  key={label}
                  className="rounded-control border border-border bg-fill px-3 py-2.5"
                >
                  <div className="text-caption text-ink-3">{label}</div>
                  <div className="mt-1 text-body font-semibold tabular-nums text-foreground">
                    {val}
                  </div>
                </div>
              ))}
            </div>

            {usage.summary.uncountedStreamCalls > 0 ? (
              <Notice tone="info" title="部分流式调用上游未回报令牌数">
                当前范围内有 {String(usage.summary.uncountedStreamCalls)}{" "}
                次流式调用的上游未返回用量字段，令牌数已如实记为 0。
              </Notice>
            ) : null}

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-ui font-medium text-foreground">应用 × 日期矩阵（UTC）</h3>
                <span className="text-caption tabular-nums text-ink-3">
                  {usage.since} 至 {usage.until}
                </span>
              </div>
              {matrix === null || matrix.rows.length === 0 ? (
                <p className="text-ui text-ink-2">当前时间范围内暂无调用汇总。</p>
              ) : (
                <div className="overflow-x-auto rounded-control border border-border">
                  <table
                    className="w-full border-collapse text-left text-ui"
                    aria-label="应用按日用量矩阵"
                  >
                    <thead>
                      <tr className="border-b border-border bg-fill text-caption text-ink-3">
                        <th className="px-3 py-2 font-medium whitespace-nowrap">应用</th>
                        {matrix.days.map((day) => (
                          <th
                            key={day}
                            className="px-3 py-2 font-medium whitespace-nowrap tabular-nums"
                          >
                            {day}
                          </th>
                        ))}
                        <th className="px-3 py-2 font-medium whitespace-nowrap">合计</th>
                      </tr>
                    </thead>
                    <tbody>
                      {matrix.rows.map((row) => (
                        <tr key={row.appSlug} className="border-b border-border last:border-b-0">
                          <td className="px-3 py-2 font-medium whitespace-nowrap">
                            <InlineCode>{row.appSlug}</InlineCode>
                          </td>
                          {matrix.days.map((day) => {
                            const cell = row.cells[day];
                            return (
                              <td
                                key={day}
                                className="px-3 py-2 whitespace-nowrap tabular-nums text-ink-2"
                              >
                                {cell === undefined ? (
                                  <span className="text-ink-4">—</span>
                                ) : (
                                  <div>
                                    <div className="text-foreground">
                                      {formatTokenCount(cell.totalTokens)} tok
                                    </div>
                                    <div className="text-caption text-ink-3">
                                      {String(cell.calls)} 次
                                      {cell.errorCalls > 0
                                        ? `（失败 ${String(cell.errorCalls)}）`
                                        : ""}
                                    </div>
                                  </div>
                                )}
                              </td>
                            );
                          })}
                          <td className="px-3 py-2 whitespace-nowrap tabular-nums font-medium">
                            <div>{formatTokenCount(row.totalTokens)} tok</div>
                            <div className="text-caption font-normal text-ink-3">
                              {String(row.totalCalls)} 次
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="space-y-3 border-t border-border pt-4">
          <h3 className="text-ui font-medium text-foreground">近期调用明细</h3>
          {appsUsage.recordsFailure !== null ? (
            <Notice
              tone="error"
              title={`调用明细拉取失败：${appsUsage.recordsFailure.explanation.title}`}
              requestId={appsUsage.recordsFailure.requestId}
            >
              {appsUsage.recordsFailure.explanation.detail}
            </Notice>
          ) : null}

          {!appsUsage.recordsLoaded && appsUsage.recordsPending ? (
            <p className="text-ui text-ink-2">正在加载近期调用明细……</p>
          ) : records.length === 0 ? (
            <p className="text-ui text-ink-2">暂无符合条件的调用明细。</p>
          ) : (
            <ItemList aria-label="近期调用明细列表" className="space-y-2">
              {records.map((rec) => (
                <li
                  key={rec.id}
                  className="rounded-control border border-border bg-card px-3 py-2.5 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-caption tabular-nums text-ink-3">
                      {formatLocalTime(rec.occurredAt)}
                    </span>
                    <InlineCode className="text-caption">{rec.appSlug}</InlineCode>
                    <span className="text-ui font-medium text-foreground break-all">
                      {rec.capability === "" ? "透传" : rec.capability} → {rec.model}
                    </span>
                    {rec.stream ? <StatusBadge tone="neutral">流式</StatusBadge> : null}
                    <StatusBadge tone={recordStatusTone(rec.status)}>
                      {String(rec.status)}
                    </StatusBadge>
                    <span className="text-caption tabular-nums text-ink-3">
                      {String(rec.latencyMs)} ms
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-2">
                    <span className="tabular-nums">
                      {rec.usageSource === "unavailable"
                        ? "上游未回报"
                        : `${formatTokenCount(rec.totalTokens)} tok（输入 ${formatTokenCount(rec.promptTokens)} / 输出 ${formatTokenCount(rec.completionTokens)} · ${usageSourceLabel(rec.usageSource)}）`}
                    </span>
                    {rec.providerSlug !== "" ? (
                      <span className="text-ink-3">供应商 {rec.providerSlug}</span>
                    ) : null}
                    {rec.note !== "" ? <span className="text-ink-3">备注 {rec.note}</span> : null}
                    {rec.requestId !== "" ? (
                      <span className="text-ink-3">
                        请求号 <InlineCode className="text-caption">{rec.requestId}</InlineCode>
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ItemList>
          )}

          {appsUsage.moreFailure !== null ? (
            <Notice
              tone="error"
              title={`加载更多失败：${appsUsage.moreFailure.explanation.title}`}
              requestId={appsUsage.moreFailure.requestId}
            >
              {appsUsage.moreFailure.explanation.detail}
            </Notice>
          ) : null}

          {appsUsage.hasMore ? (
            <div>
              <Button
                variant="secondary"
                size="sm"
                disabled={appsUsage.loadingMore}
                aria-busy={appsUsage.loadingMore}
                onClick={() => void appsUsage.loadMore()}
              >
                {appsUsage.loadingMore ? "正在加载…" : "加载更多"}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}
