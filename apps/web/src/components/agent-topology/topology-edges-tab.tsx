import { Button, ConfirmButton, Notice, SelectInput, StatusBadge, TextInput } from "@nexus/ui-kit";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  EDGE_KIND_LABELS,
  FUNCTIONAL_ROLE_LABELS,
  previewEdgeGuard,
  type CreateTopologyEdgeInput,
  type TopologyEdge,
  type TopologyEdgeKind,
  type TopologyNode,
} from "../../lib/agent-topology.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface TopologyEdgesTabProps {
  selectedNode: TopologyNode | undefined;
  nodes: readonly TopologyNode[];
  edges: readonly TopologyEdge[];
  nodeNames: ReadonlyMap<string, string>;
  onCreateEdge: (
    body: CreateTopologyEdgeInput,
  ) => Promise<{ ok: true; edge: TopologyEdge } | { ok: false; failure: Explanation }>;
  onDeleteEdge: (edgeId: string) => Promise<{ ok: true } | { ok: false; failure: Explanation }>;
}

function nodeOptionLabel(node: TopologyNode): string {
  return node.kind === "functional"
    ? `${node.name}（${FUNCTIONAL_ROLE_LABELS[node.functionalRole]} · L${String(node.level)}）`
    : `${node.name}（工程叶子 · L${String(node.level)}）`;
}

/**
 * 右侧编排抽屉「拓扑连线」页签：当前节点关联边清单、客户端 `previewEdgeGuard` 即时防环/超深预检与新增连线表单
 * （2026-12-11 T-0130，设计 §2.3 & §5.3）。
 */
export function TopologyEdgesTab({
  selectedNode,
  nodes,
  edges,
  nodeNames,
  onCreateEdge,
  onDeleteEdge,
}: TopologyEdgesTabProps) {
  const [edgeKind, setEdgeKind] = useState<TopologyEdgeKind>("supervises");
  const [fromNodeId, setFromNodeId] = useState<string>(() =>
    selectedNode?.kind === "functional" ? selectedNode.nodeId : "",
  );
  const [toNodeId, setToNodeId] = useState<string>(() =>
    selectedNode?.kind === "project" ? selectedNode.nodeId : "",
  );
  const [label, setLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [apiFailure, setApiFailure] = useState<Explanation | null>(null);
  const [createdNotice, setCreatedNotice] = useState<string | null>(null);

  const selectedNodeId = selectedNode?.nodeId;
  const selectedNodeKind = selectedNode?.kind;
  useEffect(() => {
    if (selectedNodeId === undefined || selectedNodeKind === undefined) return;
    if (selectedNodeKind === "functional") {
      setFromNodeId(selectedNodeId);
      setToNodeId((prev) => (prev === selectedNodeId ? "" : prev));
    } else {
      setToNodeId(selectedNodeId);
      setFromNodeId((prev) => (prev === selectedNodeId ? "" : prev));
    }
    setApiFailure(null);
    setCreatedNotice(null);
  }, [selectedNodeId, selectedNodeKind]);

  const relatedEdges = useMemo(() => {
    if (selectedNode === undefined) return edges;
    return edges.filter(
      (e) => e.fromNodeId === selectedNode.nodeId || e.toNodeId === selectedNode.nodeId,
    );
  }, [edges, selectedNode]);

  const guardPreview = useMemo(() => {
    if (fromNodeId === "" || toNodeId === "") return null;
    return previewEdgeGuard(nodes, edges, { fromNodeId, toNodeId, edgeKind });
  }, [edgeKind, edges, fromNodeId, nodes, toNodeId]);

  const canSubmit =
    !submitting && fromNodeId !== "" && toNodeId !== "" && guardPreview !== null && guardPreview.ok;

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;
    setApiFailure(null);
    setCreatedNotice(null);
    setSubmitting(true);
    const trimmedLabel = label.trim();
    const res = await onCreateEdge({
      fromNodeId,
      toNodeId,
      edgeKind,
      ...(trimmedLabel === "" ? {} : { label: trimmedLabel }),
    });
    setSubmitting(false);
    if (!res.ok) {
      setApiFailure(res.failure);
      return;
    }
    const fromName = nodeNames.get(fromNodeId) ?? fromNodeId;
    const toName = nodeNames.get(toNodeId) ?? toNodeId;
    setCreatedNotice(`${fromName} ${edgeKind === "supervises" ? "→" : "↔"} ${toName}`);
    setLabel("");
  };

  const handleDelete = async (edgeId: string): Promise<void> => {
    setApiFailure(null);
    setDeletingId(edgeId);
    const res = await onDeleteEdge(edgeId);
    setDeletingId(null);
    if (!res.ok) setApiFailure(res.failure);
  };

  return (
    <div className="space-y-5">
      {apiFailure !== null ? (
        <Notice tone="error" title={apiFailure.title} requestId={apiFailure.requestId}>
          {apiFailure.detail}
        </Notice>
      ) : null}
      {createdNotice !== null ? (
        <Notice tone="success" title="拓扑连线已建立">
          {createdNotice}
        </Notice>
      ) : null}

      <form
        onSubmit={(e) => void handleSubmit(e)}
        aria-label="新增拓扑连线表单"
        className="space-y-3.5 rounded-card border border-border bg-fill p-3.5"
      >
        <h3 className="text-ui font-medium text-foreground">新增拓扑连线</h3>

        <SelectInput
          label="连线类型"
          value={edgeKind}
          disabled={submitting}
          onChange={(e) => {
            setEdgeKind(e.target.value as TopologyEdgeKind);
            setApiFailure(null);
          }}
        >
          <option value="supervises">管辖继承边（纵向实线：上级规约向下传导，深度 ≤ 4 层）</option>
          <option value="collaborates">横向协同边（平级虚线：跨节点协同问询与意见）</option>
        </SelectInput>

        <SelectInput
          label="起点节点（上级 / 发起方）"
          value={fromNodeId}
          disabled={submitting}
          onChange={(e) => {
            setFromNodeId(e.target.value);
            setApiFailure(null);
          }}
        >
          <option value="">请选择起点节点……</option>
          {nodes.map((node) => (
            <option key={node.nodeId} value={node.nodeId}>
              {nodeOptionLabel(node)}
            </option>
          ))}
        </SelectInput>

        <SelectInput
          label="终点节点（下级 / 协同方）"
          value={toNodeId}
          disabled={submitting}
          onChange={(e) => {
            setToNodeId(e.target.value);
            setApiFailure(null);
          }}
        >
          <option value="">请选择终点节点……</option>
          {nodes.map((node) => (
            <option key={node.nodeId} value={node.nodeId}>
              {nodeOptionLabel(node)}
            </option>
          ))}
        </SelectInput>

        <TextInput
          label="连线职责说明（可选）"
          value={label}
          disabled={submitting}
          placeholder="如：研发域安全准入协同"
          onChange={(e) => setLabel(e.target.value)}
        />

        {guardPreview !== null && !guardPreview.ok ? (
          <Notice tone="info" title={guardPreview.title}>
            <div className="space-y-1.5">
              <StatusBadge tone="warn">拓扑守卫预检拦截</StatusBadge>
              <p className="break-words text-ink-2">{guardPreview.detail}</p>
            </div>
          </Notice>
        ) : null}

        <Button type="submit" size="sm" disabled={!canSubmit}>
          {submitting ? "正在建立连线…" : "建立拓扑连线"}
        </Button>
      </form>

      <section aria-label="当前关联连线清单" className="space-y-2.5">
        <h3 className="text-ui font-medium text-foreground">
          {selectedNode !== undefined ? `「${selectedNode.name}」关联连线` : "全图拓扑连线"}（
          {String(relatedEdges.length)} 条）
        </h3>

        {relatedEdges.length === 0 ? (
          <p className="text-ink-2">当前暂无拓扑连线记录。</p>
        ) : (
          <ul aria-label="拓扑连线列表" className="space-y-2">
            {relatedEdges.map((edge) => {
              const fromName = nodeNames.get(edge.fromNodeId) ?? edge.fromNodeId;
              const toName = nodeNames.get(edge.toNodeId) ?? edge.toNodeId;
              return (
                <li
                  key={edge.id}
                  className="space-y-1.5 rounded-card border border-border bg-card p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusBadge tone={edge.edgeKind === "supervises" ? "ok" : "neutral"}>
                        {EDGE_KIND_LABELS[edge.edgeKind]}
                      </StatusBadge>
                      <span className="font-medium text-foreground">
                        {fromName} {edge.edgeKind === "supervises" ? "→" : "↔"} {toName}
                      </span>
                    </div>
                    <ConfirmButton
                      variant="ghost"
                      size="sm"
                      disabled={deletingId === edge.id}
                      confirmLabel="确认移除"
                      onConfirm={() => void handleDelete(edge.id)}
                    >
                      移除
                    </ConfirmButton>
                  </div>
                  {edge.label !== "" ? (
                    <p className="break-words text-caption text-ink-2">{edge.label}</p>
                  ) : null}
                  <p className="font-mono text-caption text-ink-3">
                    建立于 {formatLocalTime(edge.createdAt)}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
