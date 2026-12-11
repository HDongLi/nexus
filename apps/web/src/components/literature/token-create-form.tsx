import { Button, Notice, SelectInput, TextInput } from "@nexus/ui-kit";
import { Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import type { Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";
import {
  parseLiteratureTokenDraft,
  type IssuedLiteratureToken,
  type LiteratureTokenDraft,
  type LiteratureTokenField,
} from "../../lib/literature.ts";
import { displayNameOf, type Project } from "../../lib/projects.ts";
import { explainWave3Failure } from "../../lib/wave3-failure.ts";

export interface LiteratureTokenCreateFormProps {
  projects: readonly Project[];
  onIssued: (issued: IssuedLiteratureToken) => void;
  onSourcePreviewChange: (source: string) => void;
  onSessionExpired: () => void;
}

const INITIAL_DRAFT: LiteratureTokenDraft = {
  source: "kuma-bridge",
  name: "",
  defaultProjectId: "",
  rateLimitPerMinute: "",
  dailyLimit: "",
};

/**
 * 外部信号源 `nx_lit_` 256 位 Bearer 令牌签发表单（2026-12-11 T-0122，设计 3A §4.1）。
 */
export function LiteratureTokenCreateForm({
  projects,
  onIssued,
  onSourcePreviewChange,
  onSessionExpired,
}: LiteratureTokenCreateFormProps) {
  const [draft, setDraft] = useState<LiteratureTokenDraft>(INITIAL_DRAFT);
  const [errors, setErrors] = useState<FieldErrors<LiteratureTokenField>>({});
  const [submitFailure, setSubmitFailure] = useState<Explanation | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const updateField = (field: LiteratureTokenField, value: string): void => {
    setDraft((prev) => ({ ...prev, [field]: value }));
    if (field === "source") onSourcePreviewChange(value);
    setErrors((prev) => (prev[field] === undefined ? prev : { ...prev, [field]: undefined }));
    setSubmitFailure(null);
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    const checked = parseLiteratureTokenDraft(draft);
    if (checked.parsed === undefined) {
      setErrors(checked.errors);
      return;
    }

    setSubmitting(true);
    setErrors({});
    setSubmitFailure(null);

    const parsed = checked.parsed;
    const res = await callApi(() =>
      api.POST("/api/v1/literature/tokens", {
        body: {
          source: parsed.source,
          name: parsed.name,
          defaultProjectId: parsed.defaultProjectId,
          rateLimitPerMinute: parsed.rateLimitPerMinute,
          dailyLimit: parsed.dailyLimit,
        },
      }),
    );
    setSubmitting(false);

    if (!res.ok) {
      if (res.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      const explained = explainWave3Failure(res.failure, res.details);
      if (res.failure.code === "literature_token_name_taken") {
        setErrors({ name: explained.title });
      }
      setSubmitFailure(explained);
      return;
    }

    setDraft((prev) => ({ ...prev, name: "" }));
    onIssued(res.data);
  };

  return (
    <form
      aria-label="签发信号源令牌表单"
      className="space-y-3 rounded-control border border-border bg-fill p-3.5"
      noValidate
      onSubmit={(e) => void handleCreate(e)}
    >
      <h3 className="font-medium text-foreground">签发新令牌</h3>

      {submitFailure !== null ? (
        <Notice tone="error" title={submitFailure.title} requestId={submitFailure.requestId}>
          {submitFailure.detail}
        </Notice>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TextInput
          label="信号源标识"
          placeholder="例如 kuma-bridge"
          autoComplete="off"
          disabled={submitting}
          value={draft.source}
          onChange={(e) => updateField("source", e.target.value)}
          error={errors.source}
        />
        <TextInput
          label="令牌名称"
          placeholder="例如 生产节点探针桥"
          autoComplete="off"
          data-autofocus
          disabled={submitting}
          value={draft.name}
          onChange={(e) => updateField("name", e.target.value)}
          error={errors.name}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <SelectInput
          label="默认关联工程"
          disabled={submitting}
          value={draft.defaultProjectId}
          onChange={(e) => setDraft((prev) => ({ ...prev, defaultProjectId: e.target.value }))}
        >
          <option value="">不绑定默认工程</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {displayNameOf(p)}
            </option>
          ))}
        </SelectInput>
        <TextInput
          label="每分钟限频"
          placeholder="留空不限（1–1000）"
          inputMode="numeric"
          autoComplete="off"
          disabled={submitting}
          value={draft.rateLimitPerMinute}
          onChange={(e) => updateField("rateLimitPerMinute", e.target.value)}
          error={errors.rateLimitPerMinute}
        />
        <TextInput
          label="每日限额"
          placeholder="留空不限（1–50000）"
          inputMode="numeric"
          autoComplete="off"
          disabled={submitting}
          value={draft.dailyLimit}
          onChange={(e) => updateField("dailyLimit", e.target.value)}
          error={errors.dailyLimit}
        />
      </div>

      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={submitting} aria-busy={submitting}>
          <Plus />
          {submitting ? "正在签发…" : "签发令牌"}
        </Button>
      </div>
    </form>
  );
}
