import { Button, Dialog, Notice, Switch, TextArea, TextInput } from "@nexus/ui-kit";
import { useState, type FormEvent } from "react";
import {
  CREDENTIAL_ENV_HINT,
  formatModelsText,
  mapFieldIssues,
  parseModelsText,
  type CreateAiGatewayProviderBody,
  type DiscoverModelsBody,
  type DiscoverModelsResult,
} from "../../lib/ai-gateway.ts";
import type { Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";

type DialogField = "slug" | "name" | "baseUrl" | "apiKeyEnvVar" | "models";

const ISSUE_PATHS: Readonly<Record<string, DialogField>> = {
  slug: "slug",
  name: "name",
  baseUrl: "baseUrl",
  apiKeyEnvVar: "apiKeyEnvVar",
  models: "models",
};

export interface ProviderDialogProps {
  onClose: () => void;
  onCreate: (body: CreateAiGatewayProviderBody) => Promise<Outcome<unknown> | null>;
  onDiscover: (body: DiscoverModelsBody) => Promise<Outcome<DiscoverModelsResult> | null>;
}

/**
 * 「新增供应商」弹窗（规格 GW-10、GW-11、GW-53、GW-54，2026-12-07 W2-P5-FE）。
 * 凭据只填环境变量名，无明文密钥框；支持按当前表单值「检测并拉取模型」自动回填模型清单。
 */
export function ProviderDialog({ onClose, onCreate, onDiscover }: ProviderDialogProps) {
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyEnvVar, setApiKeyEnvVar] = useState("");
  const [supportsStreamUsage, setSupportsStreamUsage] = useState(true);
  const [modelsText, setModelsText] = useState("");
  const [errors, setErrors] = useState<FieldErrors<DialogField>>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [discoverNote, setDiscoverNote] = useState<{
    tone: "success" | "error";
    title: string;
    detail: string;
  } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const clearField = (field: DialogField): void => {
    setErrors((prev) => (prev[field] === undefined ? prev : { ...prev, [field]: undefined }));
  };

  const runDiscover = async (): Promise<void> => {
    const trimmedUrl = baseUrl.trim();
    if (trimmedUrl === "") {
      setErrors((prev) => ({ ...prev, baseUrl: "先填写接口根地址再检测" }));
      return;
    }
    setDiscovering(true);
    setDiscoverNote(null);
    setFailure(null);
    const res = await onDiscover({ baseUrl: trimmedUrl, apiKeyEnvVar: apiKeyEnvVar.trim() });
    setDiscovering(false);
    if (res === null) return;
    if (!res.ok) {
      if (res.failure.code === "invalid_request") {
        const mapped = mapFieldIssues(res.details.issues, ISSUE_PATHS, res.failure.message);
        setErrors((prev) => ({ ...prev, ...mapped.fields }));
        if (mapped.rest.length > 0)
          setFailure({ title: "参数不合法", detail: mapped.rest.join("；") });
      } else {
        setFailure(explainFailure(res.failure, res.details));
      }
      return;
    }
    if (res.data.ok) {
      setModelsText(formatModelsText(res.data.models));
      clearField("models");
      setDiscoverNote({
        tone: "success",
        title: `✓ 联通 · ${String(res.data.latencyMs)}ms · 拉取 ${String(res.data.count)} 个模型`,
        detail:
          res.data.count > 0
            ? "已自动回填至下方模型清单，保存即可生效。"
            : "上游返回空模型清单，可在下方手动填写模型名。",
      });
    } else {
      setDiscoverNote({
        tone: "error",
        title: `检测未拉取到模型（${String(res.data.latencyMs)}ms）`,
        detail: res.data.reason,
      });
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    const local: FieldErrors<DialogField> = {};
    if (slug.trim() === "") local.slug = "请输入供应商短名";
    if (name.trim() === "") local.name = "请输入显示名称";
    if (baseUrl.trim() === "") local.baseUrl = "请输入接口根地址";
    if (Object.keys(local).length > 0) {
      setErrors(local);
      return;
    }
    setSubmitting(true);
    setErrors({});
    setFailure(null);
    const models = parseModelsText(modelsText);
    const res = await onCreate({
      slug: slug.trim(),
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      apiKeyEnvVar: apiKeyEnvVar.trim(),
      supportsStreamUsage,
      ...(models.length > 0 ? { models } : {}),
    });
    setSubmitting(false);
    if (res === null) return;
    if (res.ok) {
      onClose();
      return;
    }
    if (res.failure.code === "invalid_request") {
      const mapped = mapFieldIssues(res.details.issues, ISSUE_PATHS, res.failure.message);
      setErrors(mapped.fields);
      if (mapped.rest.length > 0)
        setFailure({ title: "提交的内容不合法", detail: mapped.rest.join("；") });
      return;
    }
    if (res.failure.code === "ai_gateway_provider_slug_taken") {
      setErrors({ slug: "供应商短名已被占用，换一个再试" });
      return;
    }
    setFailure(explainFailure(res.failure, res.details));
  };

  const formId = "ai-gateway-create-provider-form";
  const busy = submitting || discovering;

  return (
    <Dialog
      title="新增供应商"
      description="登记一个 OpenAI 兼容上游供应商；凭据只存环境变量名，不存密钥正文。"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form={formId} disabled={busy} aria-busy={submitting}>
            {submitting ? "正在保存…" : "新增供应商"}
          </Button>
        </>
      }
    >
      <form id={formId} className="space-y-4" noValidate onSubmit={(e) => void submit(e)}>
        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}
        <TextInput
          label="短名（slug）"
          placeholder="例如 local-vllm"
          hint="小写字母、数字、短横线或下划线，创建后不可修改。"
          autoComplete="off"
          spellCheck={false}
          data-autofocus
          value={slug}
          onChange={(e) => {
            setSlug(e.target.value);
            clearField("slug");
          }}
          error={errors.slug}
        />
        <TextInput
          label="显示名称"
          placeholder="例如 本机推理服务"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            clearField("name");
          }}
          error={errors.name}
        />
        <TextInput
          label="接口根地址"
          placeholder="例如 https://api.example.com/v1"
          autoComplete="off"
          spellCheck={false}
          value={baseUrl}
          onChange={(e) => {
            setBaseUrl(e.target.value);
            clearField("baseUrl");
          }}
          error={errors.baseUrl}
        />
        <TextInput
          label="凭据环境变量名"
          placeholder="例如 AI_GATEWAY_KEY_MAIN（留空表示无密钥）"
          hint={CREDENTIAL_ENV_HINT}
          autoComplete="off"
          spellCheck={false}
          value={apiKeyEnvVar}
          onChange={(e) => {
            setApiKeyEnvVar(e.target.value);
            clearField("apiKeyEnvVar");
          }}
          error={errors.apiKeyEnvVar}
        />
        <Switch
          label="流式请求自动附带用量统计"
          hint="开启后对流式对话自动注入 stream_options.include_usage。"
          checked={supportsStreamUsage}
          onCheckedChange={setSupportsStreamUsage}
          disabled={busy}
        />
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui font-medium text-foreground">模型清单（可选）</span>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              aria-busy={discovering}
              onClick={() => void runDiscover()}
            >
              {discovering ? "正在检测…" : "检测并拉取模型"}
            </Button>
          </div>
          {discoverNote !== null ? (
            <Notice tone={discoverNote.tone} title={discoverNote.title}>
              {discoverNote.detail}
            </Notice>
          ) : null}
          <TextArea
            label="模型列表"
            placeholder="每行或逗号分隔；留空时路由页可自由手填模型名"
            rows={3}
            spellCheck={false}
            value={modelsText}
            onChange={(e) => {
              setModelsText(e.target.value);
              clearField("models");
            }}
            error={errors.models}
          />
        </div>
      </form>
    </Dialog>
  );
}
