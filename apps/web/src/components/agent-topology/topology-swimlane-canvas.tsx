import { Button } from "@nexus/ui-kit";
import { Plus } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  collectHighlightedEdgeIds,
  computeNodeRelationCounts,
  groupNodesBySwimlane,
  type TopologyEdge,
  type TopologyEdgeKind,
  type TopologyNode,
} from "../../lib/agent-topology.ts";
import { TopologyNodeCard } from "./topology-node-card.tsx";

export interface TopologySwimlaneCanvasProps {
  nodes: readonly TopologyNode[];
  edges: readonly TopologyEdge[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  onCreateNode: () => void;
}

interface RawSvgEdgePath {
  readonly id: string;
  readonly edgeKind: TopologyEdgeKind;
  readonly d: string;
}

const r1 = (value: number): string => String(Math.round(value * 10) / 10);

function buildBezierD(
  fromRect: DOMRect,
  toRect: DOMRect,
  canvasRect: DOMRect,
  kind: TopologyEdgeKind,
): string {
  const fx = fromRect.left - canvasRect.left + fromRect.width / 2;
  const tx = toRect.left - canvasRect.left + toRect.width / 2;

  if (toRect.top >= fromRect.bottom - 4) {
    const fy = fromRect.bottom - canvasRect.top;
    const ty = toRect.top - canvasRect.top;
    const midY = (fy + ty) / 2;
    return `M ${r1(fx)} ${r1(fy)} C ${r1(fx)} ${r1(midY)}, ${r1(tx)} ${r1(midY)}, ${r1(tx)} ${r1(ty)}`;
  }
  if (fromRect.top >= toRect.bottom - 4) {
    const fy = fromRect.top - canvasRect.top;
    const ty = toRect.bottom - canvasRect.top;
    const midY = (fy + ty) / 2;
    return `M ${r1(fx)} ${r1(fy)} C ${r1(fx)} ${r1(midY)}, ${r1(tx)} ${r1(midY)}, ${r1(tx)} ${r1(ty)}`;
  }
  if (kind === "collaborates") {
    const fy = fromRect.bottom - canvasRect.top;
    const ty = toRect.bottom - canvasRect.top;
    const archY = Math.max(fy, ty) + 18;
    return `M ${r1(fx)} ${r1(fy)} C ${r1(fx)} ${r1(archY)}, ${r1(tx)} ${r1(archY)}, ${r1(tx)} ${r1(ty)}`;
  }
  const fy = fromRect.top - canvasRect.top;
  const ty = toRect.top - canvasRect.top;
  const archY = Math.max(4, Math.min(fy, ty) - 20);
  return `M ${r1(fx)} ${r1(fy)} C ${r1(fx)} ${r1(archY)}, ${r1(tx)} ${r1(archY)}, ${r1(tx)} ${r1(ty)}`;
}

function SwimlaneBand({
  label,
  title,
  subtitle,
  meta,
  children,
}: {
  label: string;
  title: string;
  subtitle: string;
  meta: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      className="space-y-3 rounded-panel border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-ui font-semibold text-foreground">{title}</h2>
          <p className="text-caption text-ink-2">{subtitle}</p>
        </div>
        <span className="text-caption text-ink-3">{meta}</span>
      </div>
      {children}
    </section>
  );
}

/**
 * 宽屏（不小于 768 像素）三层泳道式组织结构图与 `ResizeObserver` 纯语义类名 SVG 贝塞尔连线层
 * （2026-12-11 T-0130，设计 §5.2）：100% 采用 `styles.css` 语义类名与 `stroke="currentColor"`，零 `#hex`/`px`/内联 `style`。
 */
export function TopologySwimlaneCanvas({
  nodes,
  edges,
  selectedNodeId,
  onSelectNode,
  onCreateNode,
}: TopologySwimlaneCanvasProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [rawPaths, setRawPaths] = useState<{
    viewBox: string;
    items: readonly RawSvgEdgePath[];
  }>({ viewBox: "0 0 1 1", items: [] });

  const swimlanes = useMemo(() => groupNodesBySwimlane(nodes), [nodes]);
  const relationCounts = useMemo(() => computeNodeRelationCounts(nodes, edges), [nodes, edges]);
  const highlightedIds = useMemo(
    () => collectHighlightedEdgeIds(selectedNodeId, edges),
    [selectedNodeId, edges],
  );

  const measureGeometry = useCallback((): void => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const canvasRect = canvas.getBoundingClientRect();
    if (canvasRect.width < 1 || canvasRect.height < 1) return;

    const cardRects = new Map<string, DOMRect>();
    for (const el of canvas.querySelectorAll<HTMLElement>("[data-node-id]")) {
      const id = el.dataset.nodeId;
      if (id !== undefined && id !== "") cardRects.set(id, el.getBoundingClientRect());
    }

    const items: RawSvgEdgePath[] = [];
    for (const edge of edges) {
      const fromRect = cardRects.get(edge.fromNodeId);
      const toRect = cardRects.get(edge.toNodeId);
      if (fromRect === undefined || toRect === undefined) continue;
      items.push({
        id: edge.id,
        edgeKind: edge.edgeKind,
        d: buildBezierD(fromRect, toRect, canvasRect, edge.edgeKind),
      });
    }
    setRawPaths({ viewBox: `0 0 ${r1(canvasRect.width)} ${r1(canvasRect.height)}`, items });
  }, [edges]);

  useLayoutEffect(() => {
    measureGeometry();
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const observer = new ResizeObserver(() => measureGeometry());
    observer.observe(canvas);
    for (const el of canvas.querySelectorAll<HTMLElement>("[data-node-id]")) observer.observe(el);
    window.addEventListener("resize", measureGeometry);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measureGeometry);
    };
  }, [measureGeometry, nodes]);

  return (
    <div ref={canvasRef} className="relative space-y-6">
      <svg
        aria-hidden="true"
        data-testid="topology-edges-svg"
        viewBox={rawPaths.viewBox}
        className="pointer-events-none absolute inset-0 z-10 size-full overflow-visible"
      >
        {rawPaths.items.map((item) => (
          <path
            key={item.id}
            data-edge-id={item.id}
            data-edge-kind={item.edgeKind}
            d={item.d}
            stroke="currentColor"
            strokeDasharray={item.edgeKind === "collaborates" ? "4 4" : undefined}
            className={
              highlightedIds.has(item.id)
                ? "fill-none stroke-2 text-primary"
                : item.edgeKind === "supervises"
                  ? "fill-none stroke-1 text-border-strong"
                  : "fill-none stroke-1 text-ink-4"
            }
          />
        ))}
      </svg>

      <SwimlaneBand
        label="顶层 · 全局总控与跨工程横向职能"
        title="顶层 · 全局总控与跨工程横向职能"
        subtitle="汇聚全局总控、跨工程分诊、安全合规审查与跨机可用性巡检节点（实线为管辖继承，虚线为横向协同）"
        meta={`${String(swimlanes.topGlobal.length)} 个节点`}
      >
        {swimlanes.topGlobal.length === 0 ? (
          <div className="relative z-20 flex flex-wrap items-center justify-between gap-3 rounded-card border border-dashed border-border-strong bg-card px-4 py-3">
            <p className="text-ink-2">尚未配置顶层全局总控或横向职能节点。</p>
            <Button variant="secondary" size="sm" onClick={onCreateNode}>
              <Plus />
              新建职能节点
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
            {swimlanes.topGlobal.map((node) => (
              <TopologyNodeCard
                key={node.nodeId}
                node={node}
                selected={selectedNodeId === node.nodeId}
                relationCounts={relationCounts.get(node.nodeId)}
                onSelect={onSelectNode}
              />
            ))}
          </div>
        )}
      </SwimlaneBand>

      <SwimlaneBand
        label="中层 · 业务域主管"
        title="中层 · 业务域主管"
        subtitle="按企业五大价值链业务域承上启下，聚合本域专属宪章规约与公共能力标签并向下传导"
        meta={`${String(swimlanes.midDomain.length)} 个节点`}
      >
        {swimlanes.midDomain.length === 0 ? (
          <div className="relative z-20 rounded-card border border-dashed border-border-strong bg-card px-4 py-3">
            <p className="text-ink-2">
              尚未创建业务域主管节点；可在新建职能节点时选择「业务域主管节点」。
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
            {swimlanes.midDomain.map((node) => (
              <TopologyNodeCard
                key={node.nodeId}
                node={node}
                selected={selectedNodeId === node.nodeId}
                relationCounts={relationCounts.get(node.nodeId)}
                onSelect={onSelectNode}
              />
            ))}
          </div>
        )}
      </SwimlaneBand>

      <SwimlaneBand
        label="底层 · 在册工程叶子节点"
        title="底层 · 在册工程叶子节点（按业务域自动分组）"
        subtitle="平台在册工程实时自动物化为叶子节点，叠加在途队列、待接球与超期违约状态徽标"
        meta={`${String(swimlanes.bottomProjectGroups.length)} 个业务域分组`}
      >
        {swimlanes.bottomProjectGroups.length === 0 ? (
          <div className="relative z-20 rounded-card border border-dashed border-border-strong bg-card px-4 py-3">
            <p className="text-ink-2">平台当前暂无在册工程；新建工程后将自动物化到此处。</p>
          </div>
        ) : (
          <div className="space-y-4">
            {swimlanes.bottomProjectGroups.map((group) => (
              <div key={group.key} className="space-y-2">
                <div className="flex items-center justify-between gap-2 px-1">
                  <h3 className="text-caption font-medium text-ink-2">{group.label}</h3>
                  <span className="text-caption text-ink-3">{String(group.nodes.length)} 项</span>
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                  {group.nodes.map((node) => (
                    <TopologyNodeCard
                      key={node.nodeId}
                      node={node}
                      selected={selectedNodeId === node.nodeId}
                      relationCounts={relationCounts.get(node.nodeId)}
                      onSelect={onSelectNode}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </SwimlaneBand>
    </div>
  );
}
