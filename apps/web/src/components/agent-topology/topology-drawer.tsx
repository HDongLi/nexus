import { Button, Dialog, cn } from "@nexus/ui-kit";
import {
  FUNCTIONAL_ROLE_LABELS,
  type CreateTopologyEdgeInput,
  type CreateTopologyNodeInput,
  type DispatchTopologyTaskInput,
  type FunctionalTopologyNode,
  type ProjectTopologyNode,
  type TopologyDispatchResult,
  type TopologyDrawerTab,
  type TopologyEdge,
  type TopologyNode,
  type UpdateTopologyNodeInput,
} from "../../lib/agent-topology.ts";
import type { Explanation } from "../../lib/failure.ts";
import { useNodeTopologyLineage } from "../../lib/use-agent-topology.ts";
import { TopologyDispatchForm } from "./topology-dispatch-form.tsx";
import { TopologyEdgesTab } from "./topology-edges-tab.tsx";
import { TopologyLineagePanel } from "./topology-lineage-panel.tsx";
import { TopologyNodeForm } from "./topology-node-form.tsx";
import { TopologyProjectSummary } from "./topology-project-summary.tsx";

export interface TopologyDrawerProps {
  creatingNewNode: boolean;
  selectedNode: TopologyNode | undefined;
  tab: TopologyDrawerTab;
  onTabChange: (next: TopologyDrawerTab) => void;
  nodes: readonly TopologyNode[];
  edges: readonly TopologyEdge[];
  nodeNames: ReadonlyMap<string, string>;
  projectNodes: readonly ProjectTopologyNode[];
  onCreateNode: (
    body: CreateTopologyNodeInput,
  ) => Promise<{ ok: true; node: FunctionalTopologyNode } | { ok: false; failure: Explanation }>;
  onUpdateNode: (
    nodeId: string,
    body: UpdateTopologyNodeInput,
  ) => Promise<{ ok: true; node: FunctionalTopologyNode } | { ok: false; failure: Explanation }>;
  onDeleteNode: (
    nodeId: string,
  ) => Promise<{ ok: true; removedEdgeCount: number } | { ok: false; failure: Explanation }>;
  onCreateEdge: (
    body: CreateTopologyEdgeInput,
  ) => Promise<{ ok: true; edge: TopologyEdge } | { ok: false; failure: Explanation }>;
  onDeleteEdge: (edgeId: string) => Promise<{ ok: true } | { ok: false; failure: Explanation }>;
  onDispatch: (
    body: DispatchTopologyTaskInput,
  ) => Promise<
    { ok: true; dispatch: TopologyDispatchResult } | { ok: false; failure: Explanation }
  >;
  onClose: () => void;
}

const DRAWER_TABS: ReadonlyArray<{ id: TopologyDrawerTab; label: string }> = [
  { id: "props", label: "节点属性" },
  { id: "edges", label: "拓扑连线" },
  { id: "lineage", label: "继承规约链" },
  { id: "dispatch", label: "受控派单演练" },
];

/**
 * 右侧属性与编排抽屉（2026-12-11 T-0130，设计 §5.3）：
 * 基于 `@nexus/ui-kit` `<Dialog>`，Escape 关闭并归还焦点，提供「节点属性」「拓扑连线」「继承规约链」「受控派单演练」四页签。
 */
export function TopologyDrawer({
  creatingNewNode,
  selectedNode,
  tab,
  onTabChange,
  nodes,
  edges,
  nodeNames,
  projectNodes,
  onCreateNode,
  onUpdateNode,
  onDeleteNode,
  onCreateEdge,
  onDeleteEdge,
  onDispatch,
  onClose,
}: TopologyDrawerProps) {
  const lineageModel = useNodeTopologyLineage(
    selectedNode?.nodeId ?? null,
    !creatingNewNode && tab === "lineage" && selectedNode !== undefined,
  );

  const title = creatingNewNode
    ? "新建跨工程职能节点"
    : selectedNode !== undefined
      ? `组织编排 · ${selectedNode.name}`
      : "组织拓扑编排与受控派单";

  const description = creatingNewNode
    ? "声明式跨工程职能节点（0 常驻守护进程开销）"
    : selectedNode !== undefined
      ? selectedNode.kind === "functional"
        ? `${FUNCTIONAL_ROLE_LABELS[selectedNode.functionalRole]} · 层级 L${String(selectedNode.level)}`
        : `自动物化工程叶子 · 层级 L${String(selectedNode.level)}`
      : "选择拓扑连线或发起受 8×8 言行矩阵管辖的确定性派单";

  return (
    <Dialog
      title={title}
      description={description}
      onClose={onClose}
      className="my-0 mr-0 ml-auto max-h-dvh w-full max-w-full p-2 sm:max-w-lg sm:p-4"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="space-y-4">
        {!creatingNewNode ? (
          <div
            role="tablist"
            aria-label="组织拓扑编排页签"
            className="grid grid-cols-2 gap-1 rounded-control bg-fill p-1 sm:grid-cols-4"
          >
            {DRAWER_TABS.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onTabChange(item.id)}
                  className={cn(
                    "flex h-8 items-center justify-center rounded-control px-2 text-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "border border-border bg-card font-medium text-foreground"
                      : "border border-transparent text-ink-2 hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        ) : null}

        {creatingNewNode ? (
          <TopologyNodeForm
            mode="create"
            node={undefined}
            projectNodes={projectNodes}
            onCreate={onCreateNode}
            onUpdate={onUpdateNode}
            onDelete={onDeleteNode}
          />
        ) : tab === "props" ? (
          selectedNode === undefined ? (
            <div className="space-y-3">
              <p className="text-ink-2">请先在画布中点选一个节点，或直接新建跨工程职能节点。</p>
              <TopologyNodeForm
                mode="create"
                node={undefined}
                projectNodes={projectNodes}
                onCreate={onCreateNode}
                onUpdate={onUpdateNode}
                onDelete={onDeleteNode}
              />
            </div>
          ) : selectedNode.kind === "functional" ? (
            <TopologyNodeForm
              mode="edit"
              node={selectedNode}
              projectNodes={projectNodes}
              onCreate={onCreateNode}
              onUpdate={onUpdateNode}
              onDelete={onDeleteNode}
            />
          ) : (
            <TopologyProjectSummary node={selectedNode} onSwitchTab={onTabChange} />
          )
        ) : tab === "edges" ? (
          <TopologyEdgesTab
            selectedNode={selectedNode}
            nodes={nodes}
            edges={edges}
            nodeNames={nodeNames}
            onCreateEdge={onCreateEdge}
            onDeleteEdge={onDeleteEdge}
          />
        ) : tab === "lineage" ? (
          <TopologyLineagePanel
            lineage={lineageModel.lineage}
            pending={lineageModel.pending}
            failure={lineageModel.failure}
          />
        ) : (
          <TopologyDispatchForm
            selectedNode={selectedNode}
            nodes={nodes}
            edges={edges}
            onDispatch={onDispatch}
            onCloseDrawer={onClose}
          />
        )}
      </div>
    </Dialog>
  );
}
