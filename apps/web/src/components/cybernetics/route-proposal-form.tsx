import { Button, Notice, Panel, SelectInput, TextInput } from "@nexus/ui-kit";
import { Send } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  bridgeNodeHealthBadgeOf,
  capabilityOptionsForNode,
  initialProposalDraftFrom,
  reconcileProposalDraftOnNodesLoad,
  validateRouteProposalDraft,
  type BridgeGatewayNodeSnapshot,
  type CreateRouteProposalInput,
  type CyberneticsApproval,
  type RouteProposalDraft,
  type RouteProposalField,
} from "../../lib/cybernetics.ts";
import type { Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";

export interface RouteProposalFormProps {
  nodes: readonly BridgeGatewayNodeSnapshot[];
  nodesPending: boolean;
  nodesFailure: Explanation | null;
  onSubmit: (
    body: CreateRouteProposalInput,
  ) => Promise<{ ok: true; approval: CyberneticsApproval } | { ok: false; failure: Explanation }>;
  onClose: () => void;
}

/**
 * 拟定跨面或本机 `ai-gateway` 模型路由切换确认单内联表单（2026-12-11 T-0122，设计 3B §4.3 & §5.2）。
 * 基于 `GET /api/v1/bridge/ai-gateway-nodes` 选择目标节点、能力、在册供应商与目录模型。
 */
export function RouteProposalForm({
  nodes,
  nodesPending,
  nodesFailure,
  onSubmit,
  onClose,
}: RouteProposalFormProps) {
  const [draft, setDraft] = useState<RouteProposalDraft>(() => initialProposalDraftFrom(nodes));
  const [errors, setErrors] = useState<FieldErrors<RouteProposalField>>({});
  const [submitFailure, setSubmitFailure] = useState<Explanation | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectedNode = useMemo(
    () => nodes.find((n) => n.nodeId === draft.targetNode),
    [draft.targetNode, nodes],
  );
  const capabilityOptions = useMemo(() => capabilityOptionsForNode(selectedNode), [selectedNode]);
  const selectedProvider = useMemo(
    () => selectedNode?.providers.find((p) => p.id === draft.providerId),
    [draft.providerId, selectedNode],
  );

  const seededRef = useRef(nodes.length > 0);

  // 节点快照首次非空到达时一次性回填默认供应商与目录模型；管理员显式切为「默认供应商（不指定）」后绝不弹回。
  useEffect(() => {
    setDraft((prev) => {
      const next = reconcileProposalDraftOnNodesLoad(prev, nodes, seededRef.current);
      seededRef.current = next.seeded;
      return next.draft;
    });
  }, [nodes]);

  const setField = (patch: Partial<RouteProposalDraft>, clearErr?: RouteProposalField): void => {
    setDraft((prev) => ({ ...prev, ...patch }));
    if (clearErr !== undefined) setErrors((prev) => ({ ...prev, [clearErr]: undefined }));
    setSubmitFailure(null);
  };

  const handleNodeChange = (nextNodeId: string): void => {
    const nextNode = nodes.find((n) => n.nodeId === nextNodeId);
    const firstProv = nextNode?.providers[0];
    setField(
      {
        targetNode: nextNodeId,
        ...(nextNode === undefined
          ? {}
          : {
              capability: nextNode.defaultCapability || "text",
              providerId: firstProv?.id ?? "",
              providerSlug: firstProv?.slug ?? "",
              model: firstProv?.models[0] ?? "",
            }),
      },
      "targetNode",
    );
  };

  const handleProviderChange = (nextProviderId: string): void => {
    const nextProv = selectedNode?.providers.find((p) => p.id === nextProviderId);
    setField({
      providerId: nextProviderId,
      providerSlug: nextProv?.slug ?? "",
      ...(nextProv !== undefined && nextProv.models.length > 0
        ? { model: nextProv.models[0] ?? "" }
        : {}),
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    const checked = validateRouteProposalDraft({
      ...draft,
      providerSlug: selectedProvider?.slug ?? draft.providerSlug,
    });
    if (checked.parsed === undefined) {
      setErrors(checked.errors);
      return;
    }
    setSubmitting(true);
    setErrors({});
    setSubmitFailure(null);
    const res = await onSubmit(checked.parsed);
    setSubmitting(false);
    if (!res.ok) {
      setSubmitFailure(res.failure);
      return;
    }
    onClose();
  };

  return (
    <Panel title="拟定 AI 网关路由切换确认单" aria-label="拟定路由切换确认单">
      <form className="space-y-4" noValidate onSubmit={(e) => void handleSubmit(e)}>
        <p className="text-ink-2">
          提交后将创建待确认的路由切换确认单（同节点同能力在途唯一），经系统管理员 8
          秒两步确认后签名下发目标节点即时生效。
        </p>

        {nodesFailure !== null ? (
          <Notice
            tone="error"
            title={`网关节点快照拉取失败：${nodesFailure.title}`}
            requestId={nodesFailure.requestId}
          >
            {nodesFailure.detail}
          </Notice>
        ) : null}

        {submitFailure !== null ? (
          <Notice tone="error" title={submitFailure.title} requestId={submitFailure.requestId}>
            {submitFailure.detail}
          </Notice>
        ) : null}

        {nodesPending && nodes.length === 0 ? (
          <p className="text-ink-2">正在加载已同步的 AI 网关节点快照……</p>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {nodes.length > 0 ? (
            <SelectInput
              label="目标节点"
              disabled={submitting}
              value={draft.targetNode}
              onChange={(e) => handleNodeChange(e.target.value)}
              error={errors.targetNode}
            >
              {nodes.map((node) => (
                <option key={node.nodeId} value={node.nodeId}>
                  {node.nodeId}（{bridgeNodeHealthBadgeOf(node.overallHealth).label} · 供应商{" "}
                  {String(node.okProviders)}/{String(node.totalProviders)}）
                </option>
              ))}
            </SelectInput>
          ) : (
            <TextInput
              label="目标节点"
              placeholder="例如 local"
              autoComplete="off"
              disabled={submitting}
              value={draft.targetNode}
              onChange={(e) => setField({ targetNode: e.target.value }, "targetNode")}
              error={errors.targetNode}
            />
          )}

          <SelectInput
            label="目标能力"
            disabled={submitting}
            value={draft.capability}
            onChange={(e) => setField({ capability: e.target.value }, "capability")}
            error={errors.capability}
          >
            {capabilityOptions.map((cap) => (
              <option key={cap} value={cap}>
                {cap}
              </option>
            ))}
          </SelectInput>

          <SelectInput
            label="目标供应商"
            disabled={submitting}
            value={draft.providerId}
            onChange={(e) => handleProviderChange(e.target.value)}
          >
            <option value="">默认供应商（不指定）</option>
            {(selectedNode?.providers ?? []).map((prov) => (
              <option key={prov.id} value={prov.id}>
                {prov.name}（{prov.slug}）
              </option>
            ))}
          </SelectInput>

          {selectedProvider !== undefined && selectedProvider.models.length > 0 ? (
            <SelectInput
              label="目标模型"
              disabled={submitting}
              value={draft.model}
              onChange={(e) => setField({ model: e.target.value }, "model")}
              error={errors.model}
            >
              {selectedProvider.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </SelectInput>
          ) : (
            <TextInput
              label="目标模型"
              placeholder="例如 gpt-4.1-mini"
              autoComplete="off"
              disabled={submitting}
              value={draft.model}
              onChange={(e) => setField({ model: e.target.value }, "model")}
              error={errors.model}
            />
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <TextInput
              label="路由切换说明"
              placeholder="说明本次模型路由切换的业务原因与预期效果…"
              autoComplete="off"
              disabled={submitting}
              value={draft.summary}
              onChange={(e) => setField({ summary: e.target.value }, "summary")}
              error={errors.summary}
            />
          </div>
          <TextInput
            label="路由备注"
            placeholder="可选备注（最多 120 字）"
            autoComplete="off"
            disabled={submitting}
            value={draft.note}
            onChange={(e) => setField({ note: e.target.value }, "note")}
            error={errors.note}
          />
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
            收起
          </Button>
          <Button type="submit" size="sm" disabled={submitting} aria-busy={submitting}>
            <Send />
            {submitting ? "正在提交…" : "提交路由切换确认单"}
          </Button>
        </div>
      </form>
    </Panel>
  );
}
