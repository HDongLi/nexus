import { Button, Notice, PageBody, PageHeader, Panel, StatusBadge } from "@nexus/ui-kit";
import { Plus, RefreshCw, Send } from "lucide-react";
import { useTopologyAdminWorkspace } from "../../lib/use-agent-topology.ts";
import { TopologyCompactTree } from "./topology-compact-tree.tsx";
import { TopologyDrawer } from "./topology-drawer.tsx";
import { TopologySwimlaneCanvas } from "./topology-swimlane-canvas.tsx";

/**
 * 系统管理员完整组织拓扑编排工作台（2026-12-11 T-0130，设计 §5.1–§5.3）：
 * 顶部展示零常驻进程与四层限深汇总指标；不小于 768 像素时展示三层泳道图与纯语义 SVG 连线；窄于 768 像素时自动切换为紧凑层级树。
 */
export function TopologyAdminWorkspace({
  initialProjectId,
}: {
  initialProjectId?: string | undefined;
}) {
  const model = useTopologyAdminWorkspace(initialProjectId);
  const summary = model.summary;

  return (
    <>
      <PageHeader
        title="组织拓扑"
        description="0 常驻守护进程声明式组织树、自顶向下确定性规约继承与受 8×8 言行矩阵管辖的标准派单"
        actions={
          <>
            <Button size="sm" onClick={model.openCreateNode}>
              <Plus />
              新建职能节点
            </Button>
            <Button variant="secondary" size="sm" onClick={() => model.openDispatchDrawer()}>
              <Send />
              <span className="hidden sm:inline">发起受控派单</span>
              <span className="sm:hidden">派单</span>
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
              <RefreshCw />
            </Button>
          </>
        }
      />

      <PageBody wide>
        {model.failure !== null ? (
          <Notice
            tone="error"
            title={`组织拓扑拉取失败：${model.failure.title}`}
            requestId={model.failure.requestId}
          >
            {model.failure.detail}
          </Notice>
        ) : null}

        <Panel>
          <section
            aria-label="组织拓扑汇总指标"
            className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between"
          >
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-6">
              <div>
                <p className="text-caption text-ink-3">启用职能节点</p>
                <p className="text-body font-semibold text-foreground">
                  {summary !== undefined
                    ? `${String(summary.enabledFunctionalNodeCount)} / ${String(summary.functionalNodeCount)}`
                    : "—"}
                </p>
              </div>
              <div>
                <p className="text-caption text-ink-3">在册工程叶子</p>
                <p className="text-body font-semibold text-foreground">
                  {summary !== undefined ? String(summary.projectNodeCount) : "—"}
                </p>
              </div>
              <div>
                <p className="text-caption text-ink-3">管辖 / 协同连线</p>
                <p className="text-body font-semibold text-foreground">
                  {summary !== undefined
                    ? `${String(summary.supervisesEdgeCount)} / ${String(summary.collaboratesEdgeCount)}`
                    : "—"}
                </p>
              </div>
              <div>
                <p className="text-caption text-ink-3">当前层级深度</p>
                <p className="font-mono text-body font-semibold text-foreground">
                  {summary !== undefined
                    ? `L${String(summary.currentMaxNodeDepth)}/${String(summary.maxAllowedNodeDepth)}`
                    : "—"}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone="ok">0 常驻守护进程 · 按需队列唤醒</StatusBadge>
              <span className="text-caption text-ink-3">纵向跳数硬上界 hop ≤ 3</span>
            </div>
          </section>
        </Panel>

        {model.pending ? (
          <Panel>
            <p className="text-ink-2">正在加载组织拓扑节点与实时工程物化视图……</p>
          </Panel>
        ) : (
          <>
            <div className="hidden md:block">
              <TopologySwimlaneCanvas
                nodes={model.nodes}
                edges={model.edges}
                selectedNodeId={model.selectedNodeId}
                onSelectNode={(id) => model.openNodeDrawer(id, "props")}
                onCreateNode={model.openCreateNode}
              />
            </div>

            <div className="md:hidden">
              <TopologyCompactTree
                nodes={model.nodes}
                edges={model.edges}
                selectedNodeId={model.selectedNodeId}
                onSelectNode={(id) => model.openNodeDrawer(id, "props")}
              />
            </div>
          </>
        )}
      </PageBody>

      {model.drawerOpen ? (
        <TopologyDrawer
          creatingNewNode={model.creatingNewNode}
          selectedNode={model.selectedNode}
          tab={model.drawerTab}
          onTabChange={model.setDrawerTab}
          nodes={model.nodes}
          edges={model.edges}
          nodeNames={model.nodeNames}
          projectNodes={model.projectNodes}
          onCreateNode={model.createNode}
          onUpdateNode={model.updateNode}
          onDeleteNode={model.deleteNode}
          onCreateEdge={model.createEdge}
          onDeleteEdge={model.deleteEdge}
          onDispatch={model.dispatchTask}
          onClose={model.closeDrawer}
        />
      ) : null}
    </>
  );
}
