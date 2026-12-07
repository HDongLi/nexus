import { Button, ItemList, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Activity, RefreshCw } from "lucide-react";
import {
  formatPingMs,
  formatUptimePercent,
  uptimeMonitorStatusInfo,
  uptimeStateInfo,
  type UptimeMonitorItem,
} from "../../lib/dr-extension.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { UptimeStatusModel } from "../../lib/use-dr-extension.ts";

function UptimeMonitorRow({ item }: { item: UptimeMonitorItem }) {
  const badge = uptimeMonitorStatusInfo(item.status);

  return (
    <li className="rounded-card border border-border bg-card px-4 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words text-ui font-medium text-foreground">{item.name}</span>
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            {item.group !== "" ? (
              <span className="break-words text-caption text-ink-3">{item.group}</span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 font-mono text-caption tabular-nums text-ink-2 sm:justify-end">
          <span>24h {formatUptimePercent(item.uptime24h)}</span>
          <span>延迟 {formatPingMs(item.pingMs)}</span>
          {item.checkedAt !== "" ? (
            <time dateTime={item.checkedAt} className="text-ink-3">
              {formatLocalTime(item.checkedAt)}
            </time>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/**
 * 生产管理台「存活监控」可选扩展面板（规格 DR-16、DR-19；设计 P6 §4.3，2026-12-07 W5-P6-FE）。
 * - 面板头右侧刷新按钮触发 ?refresh=true 绕过服务端新鲜缓存；
 * - degraded 常显 Notice tone="info" 并保留缓存监控清单，unavailable 常显 Notice tone="error"；
 * - 全部文案与监控项由服务端脱敏，零内网地址或端口泄露，430px 窄屏自动折行。
 */
export function UptimeStatusPanel({ model }: { model: UptimeStatusModel }) {
  const { status } = model;
  const stateBadge = status !== undefined ? uptimeStateInfo(status.state) : null;

  return (
    <Panel
      title="存活监控"
      icon={<Activity />}
      aria-label="存活监控"
      actions={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="刷新存活监控"
          disabled={model.refreshing}
          aria-busy={model.refreshing}
          onClick={() => void model.forceRefresh()}
        >
          <RefreshCw />
        </Button>
      }
    >
      <div className="space-y-4">
        {model.failure !== null ? (
          <Notice tone="error" title="存活监控拉取失败" requestId={model.failure.requestId}>
            {model.failure.detail}
          </Notice>
        ) : null}

        {model.pending ? <p className="text-ink-2">正在加载存活监控状态……</p> : null}

        {status !== undefined && stateBadge !== null ? (
          <>
            {status.state === "degraded" ? (
              <Notice tone="info" title="监控服务暂不可达，当前展示缓存结果">
                {status.reason !== ""
                  ? status.reason
                  : "上游监控接口暂时不可达，以下仍保留最近一次成功拉取的缓存快照。"}
              </Notice>
            ) : null}

            {status.state === "unavailable" ? (
              <Notice tone="error" title="监控服务暂不可达">
                {status.reason !== "" ? status.reason : "无法从外部监控服务获取状态，请稍后重试。"}
              </Notice>
            ) : null}

            <div className="flex flex-col gap-2 rounded-card border border-border bg-fill px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone="ok">正常 {String(status.summary.up)}</StatusBadge>
                <StatusBadge tone={status.summary.down > 0 ? "fail" : "ok"}>
                  异常 {String(status.summary.down)}
                </StatusBadge>
                <StatusBadge tone={status.summary.degraded > 0 ? "warn" : "neutral"}>
                  待定/维护 {String(status.summary.degraded)}
                </StatusBadge>
                <StatusBadge tone={stateBadge.tone}>{stateBadge.label}</StatusBadge>
              </div>

              <span className="shrink-0 font-mono text-caption tabular-nums text-ink-3">
                {status.fetchedAt !== ""
                  ? `最近拉取 ${formatLocalTime(status.fetchedAt)}${status.cached ? "（缓存）" : ""}`
                  : "尚未拉取成功"}
              </span>
            </div>

            {status.monitors.length > 0 ? (
              <ItemList aria-label="存活监控项列表" className="space-y-2">
                {status.monitors.map((item) => (
                  <UptimeMonitorRow key={item.id} item={item} />
                ))}
              </ItemList>
            ) : status.state !== "unavailable" ? (
              <p className="text-ui text-ink-2">当前监控状态页没有可展示的监控项。</p>
            ) : null}
          </>
        ) : null}
      </div>
    </Panel>
  );
}
