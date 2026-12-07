import { Button, Dialog, Notice, SelectInput, TextInput } from "@nexus/ui-kit";
import { useState, type FormEvent } from "react";
import {
  APP_SLUG_RE,
  mapFieldIssues,
  type AiGatewayApp,
  type CreateAiGatewayAppBody,
} from "../../lib/ai-gateway.ts";
import type { Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { FieldErrors } from "../../lib/field-errors.ts";
import { displayNameOf, type Project } from "../../lib/projects.ts";

type IssueField = "appSlug" | "displayName" | "quotaDaily";
const ISSUE_PATHS: Readonly<Record<string, IssueField>> = {
  appSlug: "appSlug",
  displayName: "displayName",
  quotaDaily: "quotaDaily",
};

export interface AppIssueDialogProps {
  projects: readonly Project[] | undefined;
  existingSlugs: readonly string[];
  onClose: () => void;
  onCreate: (
    body: CreateAiGatewayAppBody,
  ) => Promise<Outcome<{ app: AiGatewayApp; token: string }> | null>;
  onIssued: (result: { app: AiGatewayApp; token: string }) => void;
}

/**
 * 「签发应用令牌」弹窗（规格 GW-25、GW-53、GW-54，2026-12-07 W2-P5-FE）。
 * 组合展示 GET /api/v1/projects 工程候选，同时支持手动填写任意外部服务短名。
 */
export function AppIssueDialog({
  projects,
  existingSlugs,
  onClose,
  onCreate,
  onIssued,
}: AppIssueDialogProps) {
  const [selectedProject, setSelectedProject] = useState("");
  const [appSlug, setAppSlug] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [quotaText, setQuotaText] = useState("");
  const [errors, setErrors] = useState<FieldErrors<IssueField>>({});
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const takenSet = new Set(existingSlugs.map((s) => s.toLowerCase()));
  const candidates = (projects ?? []).filter((p) => !takenSet.has(p.slug.toLowerCase()));

  const pickProject = (slug: string): void => {
    setSelectedProject(slug);
    if (slug === "") return;
    const match = projects?.find((p) => p.slug === slug);
    setAppSlug(slug);
    if (match !== undefined) setDisplayName(displayNameOf(match));
    setErrors((prev) => ({ ...prev, appSlug: undefined, displayName: undefined }));
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    const local: FieldErrors<IssueField> = {};
    const slug = appSlug.trim().toLowerCase();
    if (!APP_SLUG_RE.test(slug)) {
      local.appSlug = "应用短名须以小写字母或数字开头，可含短横线或下划线，长度 1–64";
    }
    let quotaDaily: number | null | undefined = undefined;
    const qText = quotaText.trim();
    if (qText !== "") {
      const parsed = Number(qText);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000_000) {
        local.quotaDaily = "日配额须为 1 到 1,000,000,000 的整数，或留空表示不限";
      } else {
        quotaDaily = parsed;
      }
    }
    if (Object.keys(local).length > 0) {
      setErrors(local);
      return;
    }

    setSubmitting(true);
    setErrors({});
    setFailure(null);
    const name = displayName.trim();
    const res = await onCreate({
      appSlug: slug,
      ...(name === "" ? {} : { displayName: name }),
      ...(quotaDaily === undefined ? {} : { quotaDaily }),
    });
    setSubmitting(false);
    if (res === null) return;
    if (res.ok) {
      onIssued(res.data);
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
    if (res.failure.code === "ai_gateway_app_exists") {
      setErrors({ appSlug: "该应用短名已有有效令牌，如需换新请在列表中使用「轮换」" });
      return;
    }
    setFailure(explainFailure(res.failure, res.details));
  };

  const formId = "ai-gateway-issue-app-form";

  return (
    <Dialog
      title="签发应用令牌"
      description="签发后完整明文令牌仅展示一次，库内只保留不可逆散列与前缀掩码。"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form={formId} disabled={submitting} aria-busy={submitting}>
            {submitting ? "正在签发…" : "签发令牌"}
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

        {candidates.length > 0 ? (
          <SelectInput
            label="从平台工程快速填入（可选）"
            value={selectedProject}
            onChange={(e) => pickProject(e.target.value)}
          >
            <option value="">手动输入应用短名</option>
            {candidates.map((p) => (
              <option key={p.id} value={p.slug}>
                {displayNameOf(p)}（{p.slug}）
              </option>
            ))}
          </SelectInput>
        ) : null}

        <TextInput
          label="应用短名"
          placeholder="例如 demo-app"
          hint="小写字母、数字、短横线或下划线；可用于平台工程或外部服务。"
          autoComplete="off"
          spellCheck={false}
          data-autofocus
          value={appSlug}
          onChange={(e) => {
            setAppSlug(e.target.value);
            setSelectedProject("");
            setErrors((prev) => ({ ...prev, appSlug: undefined }));
          }}
          error={errors.appSlug}
        />
        <TextInput
          label="显示名称（可选）"
          placeholder="留空则默认与应用短名相同"
          value={displayName}
          onChange={(e) => {
            setDisplayName(e.target.value);
            setErrors((prev) => ({ ...prev, displayName: undefined }));
          }}
          error={errors.displayName}
        />
        <TextInput
          label="每日令牌配额（可选）"
          placeholder="留空表示不限（按 UTC 自然日统计）"
          inputMode="numeric"
          autoComplete="off"
          value={quotaText}
          onChange={(e) => {
            setQuotaText(e.target.value);
            setErrors((prev) => ({ ...prev, quotaDaily: undefined }));
          }}
          error={errors.quotaDaily}
        />
      </form>
    </Dialog>
  );
}
