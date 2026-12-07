import { Button, Dialog, Notice, TextInput } from "@nexus/ui-kit";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import {
  buildUpdateTokenPatch,
  explainAppTasksFailure,
  hasTokenFormChanges,
  mapTokenFormIssues,
  parseTokenFormDraft,
  tokenFormDraftOf,
  type AppTaskToken,
  type IssuedAppTaskToken,
  type TokenFormDraft,
  type TokenFormField,
} from "../../lib/app-tasks.ts";
import type { Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";

export interface TokenFormDialogProps {
  projectId: string;
  /** 不传表示签发新令牌，传入则表示编辑已有令牌的名称与限频。 */
  editing?: AppTaskToken | undefined;
  onClose: () => void;
  onIssued?: ((issued: IssuedAppTaskToken) => void) | undefined;
  onUpdated?: ((token: AppTaskToken) => void) | undefined;
  onSessionExpired: () => void;
}

/**
 * 签发 / 编辑应用任务投递令牌共用弹窗（规格 AT-05、AT-06、AT-18，设计 P4，2026-12-07 W3-P4-FE）。
 * 留空限频输入框表示不限（发送 null）；所有服务端失败均在弹窗内以带 requestId 的 Notice 常显。
 */
export function TokenFormDialog({
  projectId,
  editing,
  onClose,
  onIssued,
  onUpdated,
  onSessionExpired,
}: TokenFormDialogProps) {
  const isEdit = editing !== undefined;
  const formId = useId();
  const [draft, setDraft] = useState<TokenFormDraft>(() => tokenFormDraftOf(editing));
  const [errors, setErrors] = useState<FieldErrors<TokenFormField>>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const dirty = editing === undefined || hasTokenFormChanges(editing, draft);

  const updateField = (field: TokenFormField, value: string): void => {
    setDraft((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => (prev[field] === undefined ? prev : { ...prev, [field]: undefined }));
    setFailure(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current) return;

    const checked = parseTokenFormDraft(draft);
    const parsed = checked.parsed;
    if (parsed === undefined) {
      setErrors(checked.errors);
      return;
    }

    if (editing !== undefined) {
      const patch = buildUpdateTokenPatch(editing, parsed);
      if (patch === undefined) {
        onClose();
        return;
      }
      inFlight.current = true;
      setSubmitting(true);
      setErrors({});
      setFailure(null);
      const res = await callApi(() =>
        api.PATCH("/api/v1/app-tasks/tokens/{tokenId}", {
          params: { path: { tokenId: editing.id } },
          body: patch,
        }),
      );
      inFlight.current = false;
      if (!mounted.current) return;
      setSubmitting(false);

      if (res.ok) {
        onUpdated?.(res.data.token);
        onClose();
        return;
      }
      handleFailure(res);
      return;
    }

    inFlight.current = true;
    setSubmitting(true);
    setErrors({});
    setFailure(null);
    const res = await callApi(() =>
      api.POST("/api/v1/app-tasks/tokens", {
        body: {
          projectId,
          name: parsed.name,
          rateLimitPerMinute: parsed.rateLimitPerMinute,
          dailyLimit: parsed.dailyLimit,
        },
      }),
    );
    inFlight.current = false;
    if (!mounted.current) return;
    setSubmitting(false);

    if (res.ok) {
      onIssued?.(res.data);
      onClose();
      return;
    }
    handleFailure(res);
  };

  const handleFailure = (
    res: Extract<Awaited<ReturnType<typeof callApi>>, { ok: false }>,
  ): void => {
    if (res.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    const explained = explainAppTasksFailure(res.failure, res.details);
    if (res.failure.code === "app_tasks_token_name_taken") {
      setErrors({ name: explained.title });
      setFailure(explained);
      return;
    }
    if (res.failure.code === "invalid_request") {
      const mapped = mapTokenFormIssues(res.details.issues, explained.detail);
      setErrors(mapped.fields);
      setFailure({
        title: explained.title,
        detail: mapped.rest.length > 0 ? mapped.rest.join("；") : explained.detail,
        ...(explained.requestId === undefined ? {} : { requestId: explained.requestId }),
      });
      return;
    }
    setFailure(explained);
  };

  return (
    <Dialog
      title={isEdit ? "编辑应用任务令牌" : "签发应用任务令牌"}
      description={
        isEdit
          ? "修改名称或限频配置后立即生效，绑定工程与现有令牌明文保持不变。"
          : "令牌强绑定当前工程。签发后完整明文仅显示这一次，库内只保留不可逆散列与前缀掩码。"
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={submitting || (isEdit && !dirty)}
            aria-busy={submitting}
          >
            {submitting ? (isEdit ? "正在保存…" : "正在签发…") : isEdit ? "保存" : "签发令牌"}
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
          label="名称"
          placeholder="例如 生产巡检机器人"
          hint="1–64 个字符，同一工程内不区分大小写唯一。"
          autoComplete="off"
          data-autofocus
          disabled={submitting}
          value={draft.name}
          onChange={(e) => updateField("name", e.target.value)}
          error={errors.name}
        />

        <TextInput
          label="每分钟限频（次/分）"
          placeholder="留空表示不限"
          hint="整数 1–1000，留空表示不限。"
          inputMode="numeric"
          autoComplete="off"
          disabled={submitting}
          value={draft.rateLimitPerMinute}
          onChange={(e) => updateField("rateLimitPerMinute", e.target.value)}
          error={errors.rateLimitPerMinute}
        />

        <TextInput
          label="每日限额（条/日）"
          placeholder="留空表示不限"
          hint="整数 1–10000（按 UTC 自然日重置），留空表示不限。"
          inputMode="numeric"
          autoComplete="off"
          disabled={submitting}
          value={draft.dailyLimit}
          onChange={(e) => updateField("dailyLimit", e.target.value)}
          error={errors.dailyLimit}
        />
      </form>
    </Dialog>
  );
}
