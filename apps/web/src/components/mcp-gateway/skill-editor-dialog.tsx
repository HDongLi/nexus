import { Button, Dialog, Notice, Switch, TextArea, TextInput } from "@nexus/ui-kit";
import { useState, type FormEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  parseSkillDraft,
  type CreateSkillBody,
  type McpTargetObjectType,
  type McpToolMutability,
} from "../../lib/mcp-gateway.ts";
import { MutabilityAndTargetFields } from "./mutability-fields.tsx";

/**
 * 全局与工程共用 SKILL.md 新建/编辑模态框（2026-12-11 T-0128，2026-12-12 T-0138 增补客观可变性与实体标签；严守单文件 ≤ 300 行）：
 * 提交命中 422 凭据安检时在框内常显 Notice（含命中类型与 requestId），完整保留用户已输入草稿。
 */

export interface SkillInitialValues {
  slug: string;
  title: string;
  description: string;
  contentMarkdown: string;
  mutability: McpToolMutability;
  targetObjectTypes: readonly McpTargetObjectType[];
  enabled: boolean;
}

export function SkillEditorDialog({
  dialogTitle,
  dialogDescription,
  initial,
  onSave,
  onClose,
}: {
  dialogTitle: string;
  dialogDescription: string;
  initial?: SkillInitialValues | undefined;
  onSave: (body: CreateSkillBody) => Promise<Explanation | null>;
  onClose: () => void;
}) {
  const [slug, setSlug] = useState(initial?.slug ?? "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [contentMarkdown, setContentMarkdown] = useState(initial?.contentMarkdown ?? "");
  const [mutability, setMutability] = useState<McpToolMutability>(
    initial?.mutability ?? "read_only",
  );
  const [targetObjectTypes, setTargetObjectTypes] = useState<McpTargetObjectType[]>(() => [
    ...(initial?.targetObjectTypes ?? []),
  ]);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const parsed = parseSkillDraft({
      slug,
      title,
      description,
      contentMarkdown,
      mutability,
      targetObjectTypes,
      enabled,
    });
    if (!parsed.ok) {
      setFailure({ title: "表单内容未通过校验", detail: parsed.message });
      return;
    }
    setSaving(true);
    setFailure(null);
    const err = await onSave(parsed.value);
    setSaving(false);
    if (err !== null) {
      setFailure(err);
      return;
    }
    onClose();
  };

  return (
    <Dialog
      title={dialogTitle}
      description={dialogDescription}
      onClose={onClose}
      className="max-w-xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 pb-6">
        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <TextInput
            data-autofocus
            label="短名（slug）"
            placeholder="例如：review-guide"
            hint="小写字母、数字、短横线或单下划线，禁含 __"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            disabled={saving}
          />
          <TextInput
            label="标题"
            placeholder="例如：代码审查规约"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={saving}
          />
        </div>

        <TextInput
          label="简介（可选）"
          placeholder="一句话说明适用场景与约束要点"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          disabled={saving}
        />

        <TextArea
          label="SKILL.md 正文"
          placeholder={"# 规约标题\n在此编写 Markdown 规范正文（严禁硬编码私钥或令牌）"}
          rows={8}
          className="font-mono text-caption"
          value={contentMarkdown}
          onChange={(e) => setContentMarkdown(e.target.value)}
          disabled={saving}
        />

        <MutabilityAndTargetFields
          mutability={mutability}
          onMutabilityChange={setMutability}
          targetObjectTypes={targetObjectTypes}
          onTargetObjectTypesChange={setTargetObjectTypes}
          disabled={saving}
        />

        <Switch
          label="启用此 Skill"
          hint="停用后不会暴露在生效能力快照、OpenHands 会话与外部 MCP prompts 清单中"
          checked={enabled}
          onCheckedChange={setEnabled}
          disabled={saving}
        />

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "保存中…" : "保存 Skill"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
