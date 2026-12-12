import { InlineCode, Panel, StatusBadge, cn } from "@nexus/ui-kit";
import { useMemo } from "react";
import {
  FUNCTIONAL_ROLE_LABELS,
  buildCompactTopologyTree,
  type CompactTreeEntry,
  type ProjectTopologyNode,
  type TopologyEdge,
  type TopologyNode,
} from "../../lib/agent-topology.ts";

export interface TopologyCompactTreeProps {
  nodes: readonly TopologyNode[];
  edges: readonly TopologyEdge[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}

function CompactProjectBadges({ node }: { node: ProjectTopologyNode }) {
  const idle =
    node.openQueueCount === 0 &&
    node.activeStalkerCount === 0 &&
    node.pendingBallCount === 0 &&
    node.overdueCount === 0;
  if (idle) return <span className="text-caption text-ink-3">静默待命</span>;
  return (
    <>
      {node.openQueueCount > 0 ? (
        <StatusBadge tone="neutral">队列 {String(node.openQueueCount)}</StatusBadge>
      ) : null}
      {node.pendingBallCount > 0 ? (
        <StatusBadge tone="warn">待接球 {String(node.pendingBallCount)}</StatusBadge>
      ) : null}
      {node.overdueCount > 0 ? (
        <StatusBadge tone="fail">违约 {String(node.overdueCount)}</StatusBadge>
      ) : null}
    </>
  );
}

function CompactTreeBranch({
  entry,
  selectedNodeId,
  onSelectNode,
}: {
  entry: CompactTreeEntry;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}) {
  const { node } = entry;
  const selected = selectedNodeId === node.nodeId;

  return (
    <li
      role="treeitem"
      aria-selected={selected}
      aria-expanded={entry.children.length > 0 ? true : undefined}
      className="min-w-0 space-y-2"
    >
      <button
        type="button"
        onClick={() => onSelectNode(node.nodeId)}
        className={cn(
          "w-full min-w-0 space-y-1.5 rounded-card border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
          selected ? "border-primary bg-brand-soft" : "border-border bg-card hover:bg-fill",
        )}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <InlineCode className="text-caption">L{String(node.level)}</InlineCode>
          {node.kind === "functional" ? (
            <StatusBadge tone={node.enabled ? "ok" : "neutral"}>
              {FUNCTIONAL_ROLE_LABELS[node.functionalRole]}
            </StatusBadge>
          ) : (
            <span className="text-caption text-ink-3">
              工程叶子 · {node.domainCategory !== "" ? node.domainCategory : "未分组"}
            </span>
          )}
        </div>

        <p className="break-words font-medium text-foreground">{node.name}</p>

        <div className="flex flex-wrap items-center gap-1.5">
          {node.kind === "project" ? <CompactProjectBadges node={node} /> : null}
          {entry.collaborators.length > 0 ? (
            <span className="break-words text-caption text-ink-3">
              协同：{entry.collaborators.join("、")}
            </span>
          ) : null}
        </div>
      </button>

      {entry.children.length > 0 ? (
        <ul role="group" className="min-w-0 space-y-2 border-l border-border-strong pl-3">
          {entry.children.map((child) => (
            <CompactTreeBranch
              key={child.key}
              entry={child}
              selectedNodeId={selectedNodeId}
              onSelectNode={onSelectNode}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * 窄于 768 像素（`430×932`）零横向溢出紧凑层级树视图（2026-12-11 T-0130，设计 §5.2）。
 * 从 `L1` 根职能节点递归展开 `supervises` 子节点，底部归组尚未挂载上级的独立在册工程叶子。
 */
export function TopologyCompactTree({
  nodes,
  edges,
  selectedNodeId,
  onSelectNode,
}: TopologyCompactTreeProps) {
  const tree = useMemo(() => buildCompactTopologyTree(nodes, edges), [nodes, edges]);

  return (
    <Panel className="min-w-0 space-y-4">
      <div className="min-w-0 space-y-1">
        <h2 className="text-ui font-semibold text-foreground">组织拓扑紧凑层级树</h2>
        <p className="text-caption text-ink-2">
          点选任意节点打开编排抽屉查看继承规约或发起受控派单。
        </p>
      </div>

      {tree.roots.length === 0 && tree.standaloneProjects.length === 0 ? (
        <p className="text-ink-2">当前暂无职能节点或在册工程叶子节点。</p>
      ) : (
        <ul role="tree" aria-label="组织拓扑层级树" className="min-w-0 space-y-2.5">
          {tree.roots.map((root) => (
            <CompactTreeBranch
              key={root.key}
              entry={root}
              selectedNodeId={selectedNodeId}
              onSelectNode={onSelectNode}
            />
          ))}
          {tree.standaloneProjects.map((proj) => (
            <CompactTreeBranch
              key={proj.nodeId}
              entry={{ key: proj.nodeId, node: proj, collaborators: [], children: [] }}
              selectedNodeId={selectedNodeId}
              onSelectNode={onSelectNode}
            />
          ))}
        </ul>
      )}
    </Panel>
  );
}
