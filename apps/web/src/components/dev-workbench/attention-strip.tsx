import { Notice, StatusBadge, buttonClass, cn } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { FlaskConical, FolderGit2, Inbox, MailCheck, Server } from "lucide-react";
import type { WorkbenchFilter, WorkbenchSummary } from "../../lib/dev-workbench.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatColumnUnread, totalBadgeLabel, type ColumnState } from "../../lib/receipt-inbox.ts";
import { useCountsMirror } from "../../lib/use-feedback.ts";

export interface AttentionStripProps {
  summary: WorkbenchSummary;
  filter: WorkbenchFilter;
  onFilterChange: (next: WorkbenchFilter) => void;
  userReceipts: ColumnState;
  platformReceipts: ColumnState;
  overviewLoaded: boolean;
  overviewFailure: Explanation | null;
  bindingsFailure: Explanation | null;
  dataMapFailure: Explanation | null;
  isAdmin: boolean;
  /** 没有选中工程时，全局源（绑定/数据地图）的错误提示就地显示在态势条下方（DW-13）。 */
  hasSelectedProject: boolean;
}

const CARD_SHELL =
  "flex min-w-0 flex-col justify-between gap-2 rounded-card bg-card p-4 text-left text-card-foreground shadow-soft";

const CARD_INTERACTIVE =
  "transition-colors duration-150 hover:bg-fill focus-visible:ring-2 focus-visible:ring-ring/50 outline-none";

/**
 * 管理员专属待分拣意见轻链（DW-05）：
 * 只在 isAdmin === true 时挂载，经 useCountsMirror 订阅侧栏徽章缓存，普通用户绝不挂载且零请求。
 */
function AdminFeedbackChip() {
  const counts = useCountsMirror();
  const data = counts?.ok === true ? counts.data : null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-card bg-card px-4 py-2.5 shadow-soft">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-ui">
        <Inbox aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        <span className="font-medium text-foreground">待分拣意见</span>
        {data !== null ? (
          <>
            <StatusBadge tone={data.pending > 0 ? "warn" : "neutral"}>
              待分拣 {String(data.pending)}
            </StatusBadge>
            {data.questioned > 0 ? (
              <StatusBadge tone="neutral">追问中 {String(data.questioned)}</StatusBadge>
            ) : null}
          </>
        ) : (
          <span className="text-caption text-ink-3">同步中…</span>
        )}
      </div>
      <Link to="/feedback" className={buttonClass({ variant: "ghost", size: "sm" })}>
        去分拣
      </Link>
    </div>
  );
}

/**
 * 顶部全局态势条（Phase 2A D1，DW-05、DW-13、DW-18，2026-12-07）：
 * 桌面 4 列、窄屏 2×2 网格；分别聚合工程与会话、沙盒与冲突、未读回执、发布与数据。
 */
export function AttentionStrip({
  summary,
  filter,
  onFilterChange,
  userReceipts,
  platformReceipts,
  overviewLoaded,
  overviewFailure,
  bindingsFailure,
  dataMapFailure,
  isAdmin,
  hasSelectedProject,
}: AttentionStripProps) {
  const receiptsLoaded = userReceipts.loaded && platformReceipts.loaded;
  const receiptFailed = userReceipts.failure !== null || platformReceipts.failure !== null;
  const unreadLabel = receiptsLoaded
    ? (totalBadgeLabel(userReceipts, platformReceipts) ?? "0")
    : "…";
  const hasUnread = unreadLabel !== "0" && unreadLabel !== "…";
  const bindingAlerts = summary.unhealthyBindings + summary.aheadBindings;
  const opsAlerts = bindingAlerts + summary.dataWarningProjects;

  return (
    <section aria-label="全局态势" className="space-y-3">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {/* 卡 1：工程与会话 */}
        <button
          type="button"
          onClick={() => onFilterChange(filter === "working" ? "all" : "working")}
          aria-pressed={filter === "working"}
          className={cn(
            CARD_SHELL,
            CARD_INTERACTIVE,
            filter === "working" && "ring-2 ring-primary/40",
          )}
        >
          <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
            <span className="truncate font-medium">工程与会话</span>
            <FolderGit2 aria-hidden="true" className="size-4 shrink-0" />
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-title font-semibold tabular-nums text-foreground">
              {String(summary.totalProjects)}
            </span>
            {!overviewLoaded && overviewFailure !== null ? (
              <StatusBadge tone="fail">总览异常</StatusBadge>
            ) : summary.workingSessions > 0 ? (
              <StatusBadge tone="warn">在干活 {String(summary.workingSessions)}</StatusBadge>
            ) : (
              <span className="text-caption text-ink-3">空闲</span>
            )}
          </div>
          <p className="truncate text-caption text-ink-2">
            在跑聊天位 {String(summary.runningChats)}
            {overviewFailure !== null ? " · 总览异常" : ""}
          </p>
        </button>

        {/* 卡 2：沙盒与冲突（点击一键切到「需关注」筛选，DW-05） */}
        <button
          type="button"
          onClick={() => onFilterChange(filter === "attention" ? "all" : "attention")}
          aria-pressed={filter === "attention"}
          className={cn(
            CARD_SHELL,
            CARD_INTERACTIVE,
            filter === "attention" && "ring-2 ring-primary/40",
          )}
        >
          <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
            <span className="truncate font-medium">沙盒与冲突</span>
            <FlaskConical aria-hidden="true" className="size-4 shrink-0" />
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-title font-semibold tabular-nums text-foreground">
              {String(summary.activeSandboxes)}
            </span>
            {summary.conflictSandboxes > 0 ? (
              <StatusBadge tone="warn">有冲突记录 {String(summary.conflictSandboxes)}</StatusBadge>
            ) : (
              <span className="text-caption text-ink-3">无冲突记录</span>
            )}
          </div>
          <p className="truncate text-caption text-ink-2">
            需关注工程 {String(summary.attentionProjects)}
          </p>
        </button>

        {/* 卡 3：未读回执（复用全局 useReceiptInbox，点击直跳 /receipts） */}
        <Link to="/receipts" className={cn(CARD_SHELL, CARD_INTERACTIVE)}>
          <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
            <span className="truncate font-medium">未读回执</span>
            <MailCheck aria-hidden="true" className="size-4 shrink-0" />
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-title font-semibold tabular-nums text-foreground">
              {unreadLabel}
            </span>
            {hasUnread ? <StatusBadge tone="warn">有未读</StatusBadge> : null}
            {!receiptsLoaded && receiptFailed ? (
              <StatusBadge tone="fail">拉取失败</StatusBadge>
            ) : null}
          </div>
          <p className="truncate text-caption text-ink-2">
            {receiptsLoaded
              ? `完工 ${formatColumnUnread(userReceipts)} · 平台 ${formatColumnUnread(platformReceipts)}`
              : receiptFailed
                ? "回执拉取失败，点击查看"
                : "正在同步回执…"}
          </p>
        </Link>

        {/* 卡 4：发布与数据（直跳 /servers 与 /data-map） */}
        <div className={CARD_SHELL}>
          <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
            <span className="truncate font-medium">发布与数据</span>
            <Server aria-hidden="true" className="size-4 shrink-0" />
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-title font-semibold tabular-nums text-foreground">
              {String(opsAlerts)}
            </span>
            {bindingsFailure !== null || dataMapFailure !== null ? (
              <StatusBadge tone="fail">源异常</StatusBadge>
            ) : opsAlerts > 0 ? (
              <StatusBadge tone="warn">待处理</StatusBadge>
            ) : (
              <StatusBadge tone="ok">正常</StatusBadge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption">
            <Link to="/servers" className="text-primary hover:underline">
              发布异常/待发 {String(bindingAlerts)}
            </Link>
            <Link to="/data-map" className="text-primary hover:underline">
              数据告警 {String(summary.dataWarningProjects)}
            </Link>
          </div>
        </div>
      </div>

      {isAdmin ? <AdminFeedbackChip /> : null}

      {overviewFailure !== null ? (
        <Notice tone="error" title="会话总览拉取失败" requestId={overviewFailure.requestId}>
          {overviewFailure.detail}
        </Notice>
      ) : null}

      {!hasSelectedProject && bindingsFailure !== null ? (
        <Notice tone="error" title="发布绑定拉取失败" requestId={bindingsFailure.requestId}>
          {bindingsFailure.detail}
        </Notice>
      ) : null}

      {!hasSelectedProject && dataMapFailure !== null ? (
        <Notice tone="error" title="数据地图拉取失败" requestId={dataMapFailure.requestId}>
          {dataMapFailure.detail}
        </Notice>
      ) : null}
    </section>
  );
}
