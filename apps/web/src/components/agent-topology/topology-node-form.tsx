import {
  Button,
  ConfirmButton,
  InlineCode,
  Notice,
  SelectInput,
  Switch,
  TextArea,
  TextInput,
} from "@nexus/ui-kit";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  EMPTY_TOPOLOGY_NODE_DRAFT,
  draftFromFunctionalNode,
  parseSkillInput,
  parseTopologyNodeDraft,
  type TopologyNodeDraft,
  type TopologyNodeFieldErrors,
} from "../../lib/agent-topology-failure.ts";
import {
  FUNCTIONAL_ROLE_OPTIONS,
  type CreateTopologyNodeInput,
  type FunctionalRole,
  type FunctionalTopologyNode,
  type ProjectTopologyNode,
  type UpdateTopologyNodeInput,
} from "../../lib/agent-topology.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { TopologyDomainField } from "./topology-domain-field.tsx";

export interface TopologyNodeFormProps {
  mode: "create" | "edit";
  node: FunctionalTopologyNode | undefined;
  projectNodes: readonly ProjectTopologyNode[];
  onCreate: (
    body: CreateTopologyNodeInput,
  ) => Promise<{ ok: true; node: FunctionalTopologyNode } | { ok: false; failure: Explanation }>;
  onUpdate: (
    nodeId: string,
    body: UpdateTopologyNodeInput,
  ) => Promise<{ ok: true; node: FunctionalTopologyNode } | { ok: false; failure: Explanation }>;
  onDelete: (
    nodeId: string,
  ) => Promise<{ ok: true; removedEdgeCount: number } | { ok: false; failure: Explanation }>;
}

/**
 * 右侧编排抽屉「节点属性」页签：新建/编辑跨工程职能节点与两步确认 `ConfirmButton` 删除
 * （2026-12-11 T-0130，设计 §5.3）。
 */
export function TopologyNodeForm({
  mode,
  node,
  projectNodes,
  onCreate,
  onUpdate,
  onDelete,
}: TopologyNodeFormProps) {
  const [draft, setDraft] = useState<TopologyNodeDraft>(() =>
    mode === "edit" && node !== undefined
      ? draftFromFunctionalNode(node)
      : EMPTY_TOPOLOGY_NODE_DRAFT,
  );
  const [fieldErrors, setFieldErrors] = useState<TopologyNodeFieldErrors>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);

  const resetKey = `${mode}:${node?.nodeId ?? ""}`;
  const appliedKeyRef = useRef(resetKey);
  useEffect(() => {
    if (appliedKeyRef.current === resetKey) return;
    appliedKeyRef.current = resetKey;
    setDraft(
      mode === "edit" && node !== undefined
        ? draftFromFunctionalNode(node)
        : EMPTY_TOPOLOGY_NODE_DRAFT,
    );
    setFieldErrors({});
    setFailure(null);
    setSavedNotice(null);
    setDeleteArmed(false);
  }, [mode, node, resetKey]);

  const parsedSkills = parseSkillInput(draft.skillsText);
  const busy = submitting || deleting;

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setFailure(null);
    setSavedNotice(null);
    const parsed = parseTopologyNodeDraft(draft);
    if (!parsed.ok) {
      setFieldErrors(parsed.errors);
      return;
    }
    setFieldErrors({});
    setSubmitting(true);
    const res =
      mode === "create"
        ? await onCreate(parsed.value)
        : node !== undefined
          ? await onUpdate(node.nodeId, parsed.value)
          : null;
    setSubmitting(false);
    if (res === null) return;
    if (!res.ok) {
      setFailure(res.failure);
      return;
    }
    setSavedNotice(mode === "create" ? "跨工程职能节点已创建。" : "职能节点属性已更新。");
  };

  const handleDelete = async (): Promise<void> => {
    if (node === undefined || deleting) return;
    setFailure(null);
    setDeleting(true);
    const res = await onDelete(node.nodeId);
    setDeleting(false);
    if (!res.ok) setFailure(res.failure);
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}
      {savedNotice !== null ? (
        <Notice tone="success" title="保存成功">
          {savedNotice}
        </Notice>
      ) : null}

      <TextInput
        label="职能节点名称"
        data-autofocus
        value={draft.name}
        disabled={busy}
        placeholder="如：全局总控、研发域主管、安全合规审查"
        error={fieldErrors.name}
        onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
      />

      <SelectInput
        label="组织职能角色"
        value={draft.functionalRole}
        disabled={busy}
        onChange={(e) =>
          setDraft((prev) => ({ ...prev, functionalRole: e.target.value as FunctionalRole }))
        }
      >
        {FUNCTIONAL_ROLE_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}（{opt.swimlaneHint}）
          </option>
        ))}
      </SelectInput>

      <TopologyDomainField
        value={draft.domainCategory}
        disabled={busy}
        error={fieldErrors.domainCategory}
        onChange={(next) => setDraft((prev) => ({ ...prev, domainCategory: next }))}
      />

      <TextArea
        label="职责宪章摘要"
        rows={3}
        value={draft.charterPrompt}
        disabled={busy}
        placeholder="填写自顶向下合并传导给下辖节点的工程宪章规约（入库过凭据安检）……"
        error={fieldErrors.charterPrompt}
        onChange={(e) => setDraft((prev) => ({ ...prev, charterPrompt: e.target.value }))}
      />

      <div className="space-y-1.5">
        <TextInput
          label="公共能力声明（Skill 标签）"
          value={draft.skillsText}
          disabled={busy}
          placeholder="多项以逗号分隔，如：contract-first, audit-trail"
          error={fieldErrors.skillsText}
          onChange={(e) => setDraft((prev) => ({ ...prev, skillsText: e.target.value }))}
        />
        {parsedSkills.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {parsedSkills.map((s) => (
              <InlineCode key={s} className="text-caption">
                {s}
              </InlineCode>
            ))}
          </div>
        ) : null}
      </div>

      <SelectInput
        label="承载执行的宿主工程（可选）"
        value={draft.hostProjectId}
        disabled={busy}
        hint="向该职能节点发起受控派单时，任务将投递至所绑定的宿主工程队列。"
        onChange={(e) => setDraft((prev) => ({ ...prev, hostProjectId: e.target.value }))}
      >
        <option value="">（不绑定宿主工程）</option>
        {projectNodes.map((proj) => (
          <option key={proj.projectId} value={proj.projectId}>
            {proj.name}（{proj.slug}）
          </option>
        ))}
      </SelectInput>

      <TextInput
        label="岗位接球时限（秒，可选）"
        type="number"
        min={60}
        max={86400}
        value={draft.responseSlaSecondsText}
        disabled={busy}
        placeholder="留空表示不设；范围 60..86400 秒"
        hint="纯客观岗位接球响应时限，派单未填显式死线时自动折算为 Stalker 初始死线。"
        error={fieldErrors.responseSlaSeconds}
        onChange={(e) => setDraft((prev) => ({ ...prev, responseSlaSecondsText: e.target.value }))}
      />

      <Switch
        label="启用该职能节点"
        hint="停用后暂停其自身及经由它的上游分支向下传导规约与受控派单"
        checked={draft.enabled}
        disabled={busy}
        onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, enabled: checked }))}
      />

      {mode === "edit" && node !== undefined ? (
        <p className="font-mono text-caption text-ink-3">
          最近更新：{formatLocalTime(node.updatedAt)}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Button type="submit" disabled={busy}>
          {submitting ? "正在保存…" : mode === "create" ? "创建职能节点" : "保存节点属性"}
        </Button>
        {mode === "edit" && node !== undefined ? (
          <ConfirmButton
            variant="secondary"
            disabled={busy}
            confirmLabel="再点一次确认删除"
            confirmTitle="将同事务级联移除该节点关联的全部拓扑连线"
            onArm={() => setDeleteArmed(true)}
            onReset={() => setDeleteArmed(false)}
            onConfirm={() => void handleDelete()}
          >
            删除职能节点
          </ConfirmButton>
        ) : null}
      </div>

      {deleteArmed ? (
        <p className="text-caption text-ink-2">
          确认删除后将移除该职能节点，并同事务清理其关联的全部管辖与协同连线；在册工程不受影响。
        </p>
      ) : null}
    </form>
  );
}
