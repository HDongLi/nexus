import { Button, InlineCode, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, History } from "lucide-react";
import {
  formatDeadlineSummary,
  formatExpectedNext,
  resolveStalkerDeepLinks,
  stalkerBallKindBadgeOf,
  stalkerBreachKindBadgeOf,
  stalkerExecutionStageBadgeOf,
  stalkerSourceLabel,
  stalkerStateLabel,
  stalkerStateTone,
  stalkerStatusBadgeOf,
  type StalkerDeepLink,
  type StalkerItem,
} from "../../lib/stalker.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface StalkerCardProps {
  item: StalkerItem;
  projectName: string | undefined;
  isSystemAdmin: boolean;
  onOpenTrajectory: (itemId: string) => void;
}

function DeepLinkAction({ link }: { link: StalkerDeepLink }) {
  const cls = buttonClass({ variant: "secondary", size: "sm" });
  if (link.kind === "dev-sandbox") {
    return (
      <Link
        to="/dev"
        search={{ project: link.projectId, channel: "build", sandbox: link.sandboxId }}
        className={cls}
      >
        <ArrowUpRight />
        {link.label}
      </Link>
    );
  }
  if (link.kind === "dev-session") {
    return (
      <Link
        to="/dev"
        search={{ project: link.projectId, channel: "ask", session: link.sessionId }}
        className={cls}
      >
        <ArrowUpRight />
        {link.label}
      </Link>
    );
  }
  if (link.kind === "dev-project") {
    return (
      <Link to="/dev" search={{ project: link.projectId, channel: "build" }} className={cls}>
        <ArrowUpRight />
        {link.label}
      </Link>
    );
  }
  return (
    <Link to={link.to} className={cls}>
      <ArrowUpRight />
      {link.label}
    </Link>
  );
}

/**
 * 单条在途事项球权卡片（2026-12-11 T-0122，设计 3B §5.2）。
 * 展示八态基徽标与五元组守卫计数、当前球权归属与法定下句集合、死线/违约时长、直达现场深链与言行步轨迹抽屉入口。
 */
export function StalkerCard({
  item,
  projectName,
  isSystemAdmin,
  onOpenTrajectory,
}: StalkerCardProps) {
  const stateTone = stalkerStateTone(item);
  const statusBadge = stalkerStatusBadgeOf(item.status);
  const roleBadge = stalkerBallKindBadgeOf(item.ballKind);
  const stageBadge = stalkerExecutionStageBadgeOf(item.executionStage);
  const breachBadge = stalkerBreachKindBadgeOf(item.breachKind);
  const deadline = formatDeadlineSummary(item);
  const links = resolveStalkerDeepLinks(item, isSystemAdmin);

  return (
    <li
      aria-label={`事项 ${item.title}`}
      className="space-y-3 rounded-card border border-border bg-card p-4 shadow-soft"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={stateTone}>
              言行步：{stalkerStateLabel(item.matrixState)}
            </StatusBadge>
            <StatusBadge tone={statusBadge.tone}>{statusBadge.label}</StatusBadge>
            <StatusBadge tone={roleBadge.tone}>责任角色：{roleBadge.label}</StatusBadge>
            <StatusBadge tone={stageBadge.tone}>执行阶段：{stageBadge.label}</StatusBadge>
            {breachBadge !== null ? (
              <StatusBadge tone={breachBadge.tone}>{breachBadge.label}</StatusBadge>
            ) : null}
            {item.parentItemId !== null ? <StatusBadge tone="neutral">派生子单</StatusBadge> : null}
            <span className="text-caption text-ink-3">{stalkerSourceLabel(item.sourceKind)}</span>
            {projectName !== undefined ? (
              <span className="text-caption font-medium text-ink-2">{projectName}</span>
            ) : item.hostNode !== null ? (
              <InlineCode className="text-caption">节点 {item.hostNode}</InlineCode>
            ) : null}
          </div>

          <h3 className="break-words text-body font-medium text-foreground">{item.title}</h3>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
            <InlineCode className="max-w-full whitespace-normal break-all text-caption">
              {item.correlationKey}
            </InlineCode>
            <span className="font-mono">连问 k={String(item.queryStreak)}/2</span>
            <span className="font-mono">
              跳数 h={String(item.hopCount)}/{String(item.maxHops)}
            </span>
            <span>更新于 {formatLocalTime(item.updatedAt)}</span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {links.map((link) => (
            <DeepLinkAction key={`${link.kind}-${link.label}`} link={link} />
          ))}
          <Button variant="secondary" size="sm" onClick={() => onOpenTrajectory(item.id)}>
            <History />
            言行步轨迹
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 rounded-control border border-border bg-fill p-3 sm:grid-cols-3">
        <div className="min-w-0 space-y-0.5">
          <span className="block text-caption text-ink-3">当前球权归属</span>
          <span className="block break-words font-medium text-foreground">{item.ballLabel}</span>
        </div>
        <div className="min-w-0 space-y-0.5">
          <span className="block text-caption text-ink-3">法定下句集合</span>
          <span className="block break-words text-ink-2">
            {formatExpectedNext(item.expectedNext)}
          </span>
        </div>
        <div className="min-w-0 space-y-0.5">
          <span className="block text-caption text-ink-3">死线与违约记时</span>
          <span
            className={
              deadline.isBreached
                ? "block break-words font-mono font-medium text-destructive"
                : "block break-words font-mono text-foreground"
            }
          >
            {deadline.primary}
            {deadline.duration !== null ? `（${deadline.duration}）` : ""}
          </span>
        </div>
      </div>
    </li>
  );
}
