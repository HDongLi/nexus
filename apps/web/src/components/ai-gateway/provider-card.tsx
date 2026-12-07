import {
  Button,
  ConfirmButton,
  InlineCode,
  Notice,
  Panel,
  StatusBadge,
  Switch,
  TextArea,
  TextInput,
} from "@nexus/ui-kit";
import { useEffect, useState, type FormEvent } from "react";
import {
  CREDENTIAL_ENV_HINT,
  formatModelsText,
  mapFieldIssues,
  parseModelsText,
  providerCredentialBadge,
  providerDeleteBlockReason,
  providerDraftOf,
  providerPatchOf,
  type AiGatewayProvider,
  type DiscoverModelsBody,
  type DiscoverModelsResult,
  type ProviderDraft,
  type UpdateAiGatewayProviderBody,
} from "../../lib/ai-gateway.ts";
import type { Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";

type EditField = "name" | "baseUrl" | "apiKeyEnvVar" | "models";
const EDIT_PATHS: Readonly<Record<string, EditField>> = {
  name: "name",
  baseUrl: "baseUrl",
  apiKeyEnvVar: "apiKeyEnvVar",
  models: "models",
};

export interface ProviderCardProps {
  provider: AiGatewayProvider;
  onSave: (
    providerId: string,
    body: UpdateAiGatewayProviderBody,
  ) => Promise<Outcome<unknown> | null>;
  onSetDefault: (providerId: string) => Promise<Outcome<unknown> | null>;
  onDelete: (providerId: string) => Promise<Outcome<unknown> | null>;
  onDiscover: (body: DiscoverModelsBody) => Promise<Outcome<DiscoverModelsResult> | null>;
}

/**
 * 单个上游供应商卡片（规格 GW-11..GW-16、GW-53、GW-54，2026-12-07 W2-P5-FE）。
 * 按表单现值「检测并拉取模型」自动回填模型清单；被路由引用或为默认时禁删并常显原因。
 */
export function ProviderCard({
  provider,
  onSave,
  onSetDefault,
  onDelete,
  onDiscover,
}: ProviderCardProps) {
  const [draft, setDraft] = useState<ProviderDraft>(() => providerDraftOf(provider));
  const [errors, setErrors] = useState<FieldErrors<EditField>>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [discoverNote, setDiscoverNote] = useState<{
    tone: "success" | "error";
    title: string;
    detail: string;
  } | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [busyAction, setBusyAction] = useState<"save" | "default" | "delete" | "discover" | null>(
    null,
  );

  useEffect(() => {
    setDraft(providerDraftOf(provider));
    setErrors({});
  }, [
    provider.id,
    provider.name,
    provider.baseUrl,
    provider.apiKeyEnvVar,
    provider.supportsStreamUsage,
    provider.updatedAt,
  ]);

  const patch = providerPatchOf(provider, draft);
  const dirty = patch !== undefined;
  const credential = providerCredentialBadge(provider);
  const blockReason = providerDeleteBlockReason(provider);
  const parsedModels = parseModelsText(draft.modelsText);
  const locked = busyAction !== null;

  const updateField = <K extends keyof ProviderDraft>(key: K, value: ProviderDraft[K]): void => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setSavedNote(null);
    if (key === "name" || key === "baseUrl" || key === "apiKeyEnvVar") {
      const field: EditField = key;
      setErrors((prev) => (prev[field] === undefined ? prev : { ...prev, [field]: undefined }));
    } else if (key === "modelsText") {
      setErrors((prev) => (prev.models === undefined ? prev : { ...prev, models: undefined }));
    }
  };

  const handleDiscover = async (): Promise<void> => {
    setBusyAction("discover");
    setDiscoverNote(null);
    setFailure(null);
    const res = await onDiscover({
      providerId: provider.id,
      ...(draft.baseUrl.trim() === "" ? {} : { baseUrl: draft.baseUrl.trim() }),
      apiKeyEnvVar: draft.apiKeyEnvVar.trim(),
    });
    setBusyAction(null);
    if (res === null) return;
    if (!res.ok) {
      if (res.failure.code === "invalid_request") {
        const mapped = mapFieldIssues(res.details.issues, EDIT_PATHS, res.failure.message);
        setErrors((prev) => ({ ...prev, ...mapped.fields }));
        if (mapped.rest.length > 0)
          setFailure({ title: "检测参数不合法", detail: mapped.rest.join("；") });
      } else {
        setFailure(explainFailure(res.failure, res.details));
      }
      return;
    }
    if (res.data.ok) {
      const nextModelsText = formatModelsText(res.data.models);
      setDraft((prev) => ({ ...prev, modelsText: nextModelsText }));
      setSavedNote(null);
      setDiscoverNote({
        tone: "success",
        title: `✓ 联通 · ${String(res.data.latencyMs)}ms · 拉取 ${String(res.data.count)} 个模型`,
        detail:
          res.data.count > 0
            ? "模型清单已回填至编辑框，请点击「保存」落库。"
            : "上游返回空列表，可手动填写模型名。",
      });
    } else {
      setDiscoverNote({
        tone: "error",
        title: `检测失败（${String(res.data.latencyMs)}ms）`,
        detail: res.data.reason,
      });
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (locked || patch === undefined) return;
    setBusyAction("save");
    setErrors({});
    setFailure(null);
    setSavedNote(null);
    const res = await onSave(provider.id, patch);
    setBusyAction(null);
    if (res === null) return;
    if (res.ok) {
      setSavedNote("已保存供应商配置。");
      return;
    }
    if (res.failure.code === "invalid_request") {
      const mapped = mapFieldIssues(res.details.issues, EDIT_PATHS, res.failure.message);
      setErrors(mapped.fields);
      if (mapped.rest.length > 0)
        setFailure({ title: "提交的内容不合法", detail: mapped.rest.join("；") });
      return;
    }
    setFailure(explainFailure(res.failure, res.details));
  };

  const handleSetDefault = async (): Promise<void> => {
    if (locked || provider.isDefault) return;
    setBusyAction("default");
    setFailure(null);
    setSavedNote(null);
    const res = await onSetDefault(provider.id);
    setBusyAction(null);
    if (res === null) return;
    if (!res.ok) setFailure(explainFailure(res.failure, res.details));
  };

  const handleDelete = async (): Promise<void> => {
    if (locked) return;
    setDeleteArmed(false);
    setBusyAction("delete");
    setFailure(null);
    const res = await onDelete(provider.id);
    setBusyAction(null);
    if (res === null) return;
    if (!res.ok) setFailure(explainFailure(res.failure, res.details));
  };

  return (
    <Panel
      aria-label={`供应商 ${provider.name}`}
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span>{provider.name}</span>
          <InlineCode>{provider.slug}</InlineCode>
          {provider.isDefault ? <StatusBadge tone="ok">默认</StatusBadge> : null}
          {provider.referencedByCount > 0 ? (
            <StatusBadge tone="neutral">引用中（{String(provider.referencedByCount)}）</StatusBadge>
          ) : null}
          <StatusBadge tone={credential.tone}>{credential.label}</StatusBadge>
        </span>
      }
    >
      <form className="space-y-4" noValidate onSubmit={(e) => void handleSave(e)}>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <TextInput
            label="显示名称"
            value={draft.name}
            onChange={(e) => updateField("name", e.target.value)}
            error={errors.name}
          />
          <TextInput
            label="接口根地址"
            autoComplete="off"
            spellCheck={false}
            value={draft.baseUrl}
            onChange={(e) => updateField("baseUrl", e.target.value)}
            error={errors.baseUrl}
          />
        </div>

        <TextInput
          label="凭据环境变量名"
          placeholder="留空表示无密钥直连"
          hint={CREDENTIAL_ENV_HINT}
          autoComplete="off"
          spellCheck={false}
          value={draft.apiKeyEnvVar}
          onChange={(e) => updateField("apiKeyEnvVar", e.target.value)}
          error={errors.apiKeyEnvVar}
        />

        <Switch
          label="流式请求自动附带用量统计"
          hint="开启后在流式对话中自动注入 stream_options.include_usage。"
          checked={draft.supportsStreamUsage}
          onCheckedChange={(checked) => updateField("supportsStreamUsage", checked)}
          disabled={locked}
        />

        <div className="space-y-2">
          <TextArea
            label="模型清单"
            hint="每行或逗号分隔；非空清单将约束路由页仅选目录内模型，留空则允许自由手填。"
            rows={3}
            spellCheck={false}
            value={draft.modelsText}
            onChange={(e) => updateField("modelsText", e.target.value)}
            error={errors.models}
          />
          {parsedModels.length > 0 ? (
            <div className="flex flex-wrap gap-1.5" aria-label="已识别模型标签">
              {parsedModels.slice(0, 16).map((model) => (
                <InlineCode key={model} className="text-caption">
                  {model}
                </InlineCode>
              ))}
              {parsedModels.length > 16 ? (
                <span className="text-caption text-ink-3">
                  共 {String(parsedModels.length)} 个模型
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            variant="secondary"
            size="sm"
            disabled={locked}
            aria-busy={busyAction === "discover"}
            onClick={() => void handleDiscover()}
          >
            {busyAction === "discover" ? "正在检测…" : "检测并拉取模型"}
          </Button>
          {provider.isDefault ? null : (
            <Button
              variant="secondary"
              size="sm"
              disabled={locked}
              aria-busy={busyAction === "default"}
              onClick={() => void handleSetDefault()}
            >
              {busyAction === "default" ? "正在设置…" : "设为默认"}
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            disabled={locked || !dirty}
            aria-busy={busyAction === "save"}
          >
            {busyAction === "save" ? "正在保存…" : "保存"}
          </Button>
          {blockReason !== null ? (
            <Button variant="ghost" size="sm" disabled title={blockReason}>
              删除
            </Button>
          ) : (
            <ConfirmButton
              size="sm"
              {...(deleteArmed ? {} : { className: "text-destructive" })}
              disabled={locked}
              confirmLabel="再点一次确认删除"
              confirmTitle="删除后不可恢复"
              onArm={() => setDeleteArmed(true)}
              onReset={() => setDeleteArmed(false)}
              onConfirm={() => void handleDelete()}
            >
              删除
            </ConfirmButton>
          )}
        </div>

        {blockReason !== null ? <p className="text-caption text-ink-3">{blockReason}</p> : null}

        {deleteArmed ? (
          <Notice tone="info" title="删除供应商之前">
            确认删除「{provider.name}」吗？删除后该供应商配置不可恢复。
          </Notice>
        ) : null}

        {discoverNote !== null ? (
          <Notice tone={discoverNote.tone} title={discoverNote.title}>
            {discoverNote.detail}
          </Notice>
        ) : null}

        {savedNote !== null ? (
          <Notice tone="success" title="保存成功">
            {savedNote}
          </Notice>
        ) : null}

        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}
      </form>
    </Panel>
  );
}
