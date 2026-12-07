import {
  Button,
  ConfirmButton,
  InlineCode,
  Notice,
  SelectInput,
  StatusBadge,
  TextInput,
} from "@nexus/ui-kit";
import { useEffect, useState, type FormEvent } from "react";
import {
  effectiveProviderOf,
  mapFieldIssues,
  parseRouteDraft,
  routeDraftOf,
  type AiGatewayProvider,
  type AiGatewayRoute,
  type ProbeRouteBody,
  type ProbeRouteResult,
  type RouteDraft,
  type RouteDraftField,
  type UpsertAiGatewayRouteBody,
} from "../../lib/ai-gateway.ts";
import type { Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";

const ROUTE_ISSUE_PATHS: Readonly<Record<string, RouteDraftField>> = {
  model: "model",
  "params.temperature": "temperature",
  "params.top_p": "top_p",
  "params.max_tokens": "max_tokens",
  note: "note",
};

export interface RouteRowProps {
  capability: string;
  route: AiGatewayRoute | undefined;
  isDefaultCapability: boolean;
  savedRoutesCount: number;
  providers: readonly AiGatewayProvider[];
  defaultProviderId: string | null;
  onSave: (capability: string, body: UpsertAiGatewayRouteBody) => Promise<Outcome<unknown> | null>;
  onDelete: (capability: string) => Promise<Outcome<unknown> | null>;
  onProbe: (body: ProbeRouteBody) => Promise<Outcome<ProbeRouteResult> | null>;
}

/**
 * 单条能力路由编辑行（规格 GW-18..GW-22、GW-53，2026-12-07 W2-P5-FE）。
 * 目标供应商目录非空时渲染 SelectInput、为空时渲染 TextInput；「测试 (1 token)」始终测当前表单现值。
 */
export function RouteRow({
  capability,
  route,
  isDefaultCapability,
  savedRoutesCount,
  providers,
  defaultProviderId,
  onSave,
  onDelete,
  onProbe,
}: RouteRowProps) {
  const [draft, setDraft] = useState<RouteDraft>(() => routeDraftOf(route));
  const [errors, setErrors] = useState<FieldErrors<RouteDraftField>>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [probeNote, setProbeNote] = useState<{
    tone: "success" | "error";
    title: string;
    detail: string;
  } | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [busyAction, setBusyAction] = useState<"save" | "probe" | "delete" | null>(null);

  useEffect(() => {
    setDraft(routeDraftOf(route));
    setErrors({});
  }, [
    capability,
    route?.model,
    route?.providerId,
    route?.note,
    route?.params.temperature,
    route?.params.top_p,
    route?.params.max_tokens,
    route?.updatedAt,
  ]);

  const defaultProvider =
    defaultProviderId === null
      ? undefined
      : providers.find((item) => item.id === defaultProviderId);
  const effectiveProvider = effectiveProviderOf(draft.providerId, providers, defaultProviderId);
  const catalogModels = effectiveProvider?.models ?? [];
  const locked = busyAction !== null;
  const deleteBlocked = route !== undefined && isDefaultCapability && savedRoutesCount > 1;

  const edit = <K extends keyof RouteDraft>(key: K, value: RouteDraft[K]): void => {
    setDraft((prev) => {
      if (key !== "providerId") return { ...prev, [key]: value };
      const nextProvider = effectiveProviderOf(String(value), providers, defaultProviderId);
      const nextModels = nextProvider?.models ?? [];
      const keepModel = nextModels.length === 0 || nextModels.includes(prev.model);
      return { ...prev, providerId: String(value), model: keepModel ? prev.model : "" };
    });
    setSavedNote(null);
    if (key !== "providerId") {
      const field: RouteDraftField = key;
      setErrors((prev) => (prev[field] === undefined ? prev : { ...prev, [field]: undefined }));
    }
  };

  const handleProbe = async (): Promise<void> => {
    if (locked) return;
    const parsed = parseRouteDraft(draft);
    if (parsed.body === undefined) {
      setErrors(parsed.errors);
      return;
    }
    setBusyAction("probe");
    setErrors({});
    setFailure(null);
    setProbeNote(null);
    const body: ProbeRouteBody = {
      capability,
      model: parsed.body.model,
      providerId: parsed.body.providerId ?? null,
      ...(parsed.body.params !== undefined && Object.keys(parsed.body.params).length > 0
        ? { params: parsed.body.params }
        : {}),
    };
    const res = await onProbe(body);
    setBusyAction(null);
    if (res === null) return;
    if (!res.ok) {
      setFailure(explainFailure(res.failure, res.details));
      return;
    }
    if (res.data.ok) {
      setProbeNote({
        tone: "success",
        title: `✓ ${String(res.data.latencyMs)}ms · ${res.data.model}`,
        detail:
          res.data.responseId === ""
            ? "1-token 探针连通正常（不计入应用用量账本）。"
            : `1-token 探针连通正常（回应编号 ${res.data.responseId}，不计入应用用量账本）。`,
      });
    } else {
      setProbeNote({
        tone: "error",
        title: `✗ 探针未通过（${String(res.data.latencyMs)}ms）`,
        detail: res.data.reason,
      });
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (locked) return;
    const parsed = parseRouteDraft(draft);
    if (parsed.body === undefined) {
      setErrors(parsed.errors);
      return;
    }
    setBusyAction("save");
    setErrors({});
    setFailure(null);
    setSavedNote(null);
    const res = await onSave(capability, parsed.body);
    setBusyAction(null);
    if (res === null) return;
    if (res.ok) {
      setSavedNote("已保存能力路由。");
      return;
    }
    if (res.failure.code === "invalid_request") {
      const mapped = mapFieldIssues(res.details.issues, ROUTE_ISSUE_PATHS, res.failure.message);
      setErrors(mapped.fields);
      if (mapped.rest.length > 0)
        setFailure({ title: "提交的内容不合法", detail: mapped.rest.join("；") });
      return;
    }
    setFailure(explainFailure(res.failure, res.details));
  };

  const handleDelete = async (): Promise<void> => {
    if (locked || route === undefined) return;
    setDeleteArmed(false);
    setBusyAction("delete");
    setFailure(null);
    setSavedNote(null);
    const res = await onDelete(capability);
    setBusyAction(null);
    if (res === null) return;
    if (!res.ok) setFailure(explainFailure(res.failure, res.details));
  };

  return (
    <li
      aria-label={`能力路由 ${capability}`}
      className="rounded-card border border-border bg-card p-4"
    >
      <form className="space-y-4" noValidate onSubmit={(e) => void handleSave(e)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <InlineCode>{capability}</InlineCode>
            {route !== undefined ? (
              <StatusBadge tone="ok">已配置</StatusBadge>
            ) : (
              <StatusBadge tone="neutral">未配置</StatusBadge>
            )}
            {isDefaultCapability && route !== undefined ? (
              <StatusBadge tone="neutral">默认能力</StatusBadge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={locked}
              aria-busy={busyAction === "probe"}
              onClick={() => void handleProbe()}
            >
              {busyAction === "probe" ? "正在测试…" : "测试 (1 token)"}
            </Button>
            <Button type="submit" size="sm" disabled={locked} aria-busy={busyAction === "save"}>
              {busyAction === "save" ? "正在保存…" : "保存"}
            </Button>
            {route !== undefined ? (
              deleteBlocked ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled
                  title="存在其他能力路由时不可删除当前默认能力"
                >
                  删除
                </Button>
              ) : (
                <ConfirmButton
                  size="sm"
                  {...(deleteArmed ? {} : { className: "text-destructive" })}
                  disabled={locked}
                  confirmLabel="再点一次确认删除"
                  confirmTitle="删除后调用该能力将不再命中此路由"
                  onArm={() => setDeleteArmed(true)}
                  onReset={() => setDeleteArmed(false)}
                  onConfirm={() => void handleDelete()}
                >
                  删除
                </ConfirmButton>
              )
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <SelectInput
            label="目标供应商"
            value={draft.providerId}
            onChange={(e) => edit("providerId", e.target.value)}
            disabled={locked}
          >
            <option value="">
              {defaultProvider !== undefined
                ? `默认（${defaultProvider.name}）`
                : "默认（尚未设置默认供应商）"}
            </option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}（{item.slug}）
              </option>
            ))}
          </SelectInput>

          {catalogModels.length > 0 ? (
            <SelectInput
              label="模型"
              value={draft.model}
              onChange={(e) => edit("model", e.target.value)}
              disabled={locked}
              error={errors.model}
            >
              <option value="">请选择模型</option>
              {draft.model !== "" && !catalogModels.includes(draft.model) ? (
                <option value={draft.model}>{draft.model}（不在当前目录）</option>
              ) : null}
              {catalogModels.map((modelName) => (
                <option key={modelName} value={modelName}>
                  {modelName}
                </option>
              ))}
            </SelectInput>
          ) : (
            <TextInput
              label="模型"
              placeholder="例如 qwen2.5-72b-instruct"
              autoComplete="off"
              spellCheck={false}
              value={draft.model}
              onChange={(e) => edit("model", e.target.value)}
              disabled={locked}
              error={errors.model}
            />
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
          <TextInput
            label="temperature（可选）"
            placeholder="0 ~ 2"
            inputMode="decimal"
            autoComplete="off"
            value={draft.temperature}
            onChange={(e) => edit("temperature", e.target.value)}
            disabled={locked}
            error={errors.temperature}
          />
          <TextInput
            label="top_p（可选）"
            placeholder="0 ~ 1"
            inputMode="decimal"
            autoComplete="off"
            value={draft.top_p}
            onChange={(e) => edit("top_p", e.target.value)}
            disabled={locked}
            error={errors.top_p}
          />
          <TextInput
            label="max_tokens（可选）"
            placeholder="1 ~ 1000000"
            inputMode="numeric"
            autoComplete="off"
            value={draft.max_tokens}
            onChange={(e) => edit("max_tokens", e.target.value)}
            disabled={locked}
            error={errors.max_tokens}
          />
          <TextInput
            label="用途备注（可选）"
            placeholder="简述场景（≤120 字）"
            value={draft.note}
            onChange={(e) => edit("note", e.target.value)}
            disabled={locked}
            error={errors.note}
          />
        </div>

        {deleteBlocked ? (
          <p className="text-caption text-ink-3">
            当前为默认能力且存在其他已配置路由，请先在上方切换默认能力后再删除。
          </p>
        ) : null}

        {deleteArmed ? (
          <Notice tone="info" title="删除能力路由之前">
            确认删除能力「{capability}」的路由映射吗？
          </Notice>
        ) : null}

        {probeNote !== null ? (
          <Notice tone={probeNote.tone} title={probeNote.title}>
            {probeNote.detail}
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
    </li>
  );
}
