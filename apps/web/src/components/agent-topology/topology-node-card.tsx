import { InlineCode, StatusBadge, cn } from "@nexus/ui-kit";
import {
  FUNCTIONAL_ROLE_LABELS,
  formatNodeRelationSummary,
  formatResponseSlaSeconds,
  type NodeRelationCounts,
  type ProjectTopologyNode,
  type TopologyNode,
} from "../../lib/agent-topology.ts";

export interface TopologyNodeCardProps {
  node: TopologyNode;
  selected: boolean;
  relationCounts: NodeRelationCounts | undefined;
  onSelect: (nodeId: string) => void;
}

function ProjectTelemetryBadges({ node }: { node: ProjectTopologyNode }) {
  const isIdle =
    node.openQueueCount === 0 &&
    node.activeStalkerCount === 0 &&
    node.pendingBallCount === 0 &&
    node.overdueCount === 0;

  if (isIdle) {
    return <span className="text-caption text-ink-3">静默待命</span>;
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {node.openQueueCount > 0 ? (
        <StatusBadge tone="neutral">在途队列 {String(node.openQueueCount)}</StatusBadge>
      ) : null}
      {node.activeStalkerCount > 0 ? (
        <StatusBadge tone="neutral">在途追溯 {String(node.activeStalkerCount)}</StatusBadge>
      ) : null}
      {node.pendingBallCount > 0 ? (
        <StatusBadge tone="warn">待接球 {String(node.pendingBallCount)}</StatusBadge>
      ) : null}
      {node.overdueCount > 0 ? (
        <StatusBadge tone="fail">超期违约 {String(node.overdueCount)}</StatusBadge>
      ) : null}
    </div>
  );
}

/**
 * 泳道画布内的拓扑节点卡（2026-12-11 T-0130，设计 §2.1 & §5.2）：
 * - 统一挂 `data-node-id` 供 `ResizeObserver` 采样 SVG 贝塞尔连线锚点；
 * - 严格遵循 ADR-0004：按钮零阴影，完整句子用 `text-ink-2`，标签计数用 `text-ink-3`，附无障碍关系摘要。
 */
export function TopologyNodeCard({
  node,
  selected,
  relationCounts,
  onSelect,
}: TopologyNodeCardProps) {
  const relationSummary = formatNodeRelationSummary(relationCounts);

  if (node.kind === "functional") {
    return (
      <button
        type="button"
        data-node-id={node.nodeId}
        aria-pressed={selected}
        onClick={() => onSelect(node.nodeId)}
        className={cn(
          "relative z-20 w-full min-w-0 space-y-2 rounded-card border p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
          selected ? "border-primary bg-brand-soft" : "border-border bg-card hover:bg-fill",
          !node.enabled && "opacity-75",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <StatusBadge tone={node.enabled ? "ok" : "neutral"}>
            {FUNCTIONAL_ROLE_LABELS[node.functionalRole]}
          </StatusBadge>
          <div className="flex items-center gap-1.5">
            {!node.enabled ? <span className="text-caption text-ink-3">已停用</span> : null}
            <InlineCode className="text-caption">L{String(node.level)}</InlineCode>
          </div>
        </div>

        <p className="break-words font-medium text-foreground">{node.name}</p>

        {node.charterPrompt.trim() !== "" ? (
          <p className="line-clamp-2 break-words text-caption text-ink-2">{node.charterPrompt}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-ink-3">
          {node.domainCategory.trim() !== "" ? <span>业务域：{node.domainCategory}</span> : null}
          <span>能力标签 {String(node.inheritedSkills.length)} 项</span>
          {node.responseSlaSeconds !== null ? (
            <StatusBadge tone="neutral">
              接球 SLA {formatResponseSlaSeconds(node.responseSlaSeconds)}
            </StatusBadge>
          ) : null}
        </div>

        <div className="border-t border-border pt-2 text-caption text-ink-3">{relationSummary}</div>
      </button>
    );
  }

  const avatarChar = node.avatar !== "" ? node.avatar : (Array.from(node.name)[0] ?? "工");

  return (
    <button
      type="button"
      data-node-id={node.nodeId}
      aria-pressed={selected}
      onClick={() => onSelect(node.nodeId)}
      className={cn(
        "relative z-20 w-full min-w-0 space-y-2 rounded-card border p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
        selected ? "border-primary bg-brand-soft" : "border-border bg-card hover:bg-fill",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-fill-strong text-caption font-medium text-foreground"
          >
            {avatarChar}
          </span>
          <span className="truncate text-caption text-ink-3">
            {node.domainCategory !== "" ? node.domainCategory : "未分组工程"}
          </span>
        </div>
        <InlineCode className="text-caption">L{String(node.level)}</InlineCode>
      </div>

      <p className="break-words font-medium text-foreground">{node.name}</p>

      <ProjectTelemetryBadges node={node} />

      <div className="border-t border-border pt-2 text-caption text-ink-3">{relationSummary}</div>
    </button>
  );
}
