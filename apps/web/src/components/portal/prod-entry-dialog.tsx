import {
  Button,
  ConfirmButton,
  Dialog,
  InlineCode,
  Notice,
  SelectInput,
  Switch,
  TextArea,
  TextInput,
} from "@nexus/ui-kit";
import { useId, useState, type FormEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  draftFromEntry,
  parseEntryDraft,
  previewEntryUrl,
  type EntryDraft,
  type EntryFieldErrors,
} from "../../lib/portal-entry-draft.ts";
import {
  PORTAL_ICON_OPTIONS,
  PORTAL_LIMITS,
  codepointLength,
  portalDisplayName,
  type AppEntryConfig,
  type EntryMode,
  type ProdAdminApp,
} from "../../lib/portal.ts";
import type { PortalMutationResult } from "../../lib/use-portal.ts";
import { PortalIcon } from "./portal-icon.tsx";
import { ProdCategoryField } from "./prod-category-field.tsx";

/**
 * 工程应用入口元数据编辑对话框（AP-14；2026-12-11 T-0124 扩展业务域分组 category）。
 * 覆盖 AppEntryConfig 全部八个字段；恢复默认采用 ConfirmButton 两步确认（零原生 confirm）。
 */
export function ProdEntryDialog({
  app,
  onSave,
  onReset,
  onClose,
}: {
  app: ProdAdminApp;
  onSave: (projectId: string, config: AppEntryConfig) => Promise<PortalMutationResult>;
  onReset: (projectId: string) => Promise<PortalMutationResult>;
  onClose: () => void;
}) {
  const formId = useId();
  const [draft, setDraft] = useState<EntryDraft>(() => draftFromEntry(app.entry));
  const [fieldErrors, setFieldErrors] = useState<EntryFieldErrors>({});
  const [submitFailure, setSubmitFailure] = useState<Explanation | null>(null);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  const busy = saving || resetting;
  const title = portalDisplayName(app);
  const descriptionCount = codepointLength(draft.description);

  const clearFieldError = (field: keyof EntryFieldErrors): void => {
    setFieldErrors((current) => {
      if (current[field] === undefined) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setSubmitFailure(null);
    const parsed = parseEntryDraft(draft);
    if (!parsed.ok) {
      setFieldErrors(parsed.errors);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    const result = await onSave(app.projectId, parsed.value);
    setSaving(false);
    if (!result.ok) {
      setSubmitFailure(result.failure);
      return;
    }
    onClose();
  };

  const handleReset = async (): Promise<void> => {
    if (busy) return;
    setSubmitFailure(null);
    setFieldErrors({});
    setResetting(true);
    const result = await onReset(app.projectId);
    setResetting(false);
    if (!result.ok) {
      setSubmitFailure(result.failure);
      return;
    }
    onClose();
  };

  return (
    <Dialog
      title={`编辑入口 · ${title}`}
      description={`工程短名 ${app.slug}。修改后立即反映在应用大厅。`}
      onClose={busy ? () => undefined : onClose}
      className="max-w-lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <ConfirmButton
            variant="ghost"
            size="sm"
            confirmLabel="确认恢复默认"
            confirmTitle="将清除自定义子路径、外部链接、业务域分组、简介与图标，恢复默认子路径与上架状态"
            disabled={busy}
            onConfirm={() => void handleReset()}
          >
            {resetting ? "正在恢复……" : "恢复默认"}
          </ConfirmButton>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" form={formId} disabled={busy} aria-busy={saving}>
              {saving ? "正在保存……" : "保存配置"}
            </Button>
          </div>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
        className="space-y-4"
      >
        <SelectInput
          label="入口模式"
          value={draft.entryMode}
          disabled={busy}
          data-autofocus
          onChange={(event) => {
            const nextMode = event.target.value as EntryMode;
            setDraft((current) => ({ ...current, entryMode: nextMode }));
            setFieldErrors((current) => {
              const next = { ...current };
              delete next.subpath;
              delete next.externalUrl;
              return next;
            });
            setSubmitFailure(null);
          }}
        >
          <option value="subpath">同源子路径（经边缘代理转发）</option>
          <option value="external">外部链接（直接跳转指定地址）</option>
        </SelectInput>

        {draft.entryMode === "subpath" ? (
          <TextInput
            label="自定义子路径"
            value={draft.subpath}
            disabled={busy}
            placeholder={app.slug}
            hint={
              <span>
                留空默认使用工程短名，将解析为{" "}
                <InlineCode className="whitespace-normal break-all">
                  {previewEntryUrl(app.slug, draft)}
                </InlineCode>
              </span>
            }
            error={fieldErrors.subpath}
            onChange={(event) => {
              setDraft((current) => ({ ...current, subpath: event.target.value }));
              clearFieldError("subpath");
            }}
          />
        ) : (
          <TextInput
            label="外部链接地址"
            value={draft.externalUrl}
            disabled={busy}
            placeholder="https://app.example.com/"
            hint="公网地址必须使用 https://；仅 localhost、回环或 .local/.internal 允许 http://。"
            error={fieldErrors.externalUrl}
            onChange={(event) => {
              setDraft((current) => ({ ...current, externalUrl: event.target.value }));
              clearFieldError("externalUrl");
            }}
          />
        )}

        <div className="flex items-end gap-3">
          <div className="min-w-0 flex-1">
            <SelectInput
              label="应用图标"
              value={draft.icon}
              disabled={busy}
              error={fieldErrors.icon}
              onChange={(event) => {
                setDraft((current) => ({ ...current, icon: event.target.value }));
                clearFieldError("icon");
              }}
            >
              {PORTAL_ICON_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </SelectInput>
          </div>
          <div className="pb-0.5">
            <PortalIcon
              icon={draft.icon}
              avatar={app.avatar}
              displayName={app.displayName}
              slug={app.slug}
            />
          </div>
        </div>

        <ProdCategoryField
          value={draft.category}
          disabled={busy}
          error={fieldErrors.category}
          onChange={(category) => {
            setDraft((current) => ({ ...current, category }));
            clearFieldError("category");
          }}
        />

        <TextArea
          label="应用简介"
          rows={3}
          value={draft.description}
          disabled={busy}
          placeholder="一句话说明这个应用用于什么场景（可选）"
          hint={`已写 ${String(descriptionCount)} / ${String(PORTAL_LIMITS.descriptionMax)} 字；留空时卡片不显示简介行。`}
          error={fieldErrors.description}
          onChange={(event) => {
            setDraft((current) => ({ ...current, description: event.target.value }));
            clearFieldError("description");
          }}
        />

        <TextInput
          label="排序权重"
          type="number"
          inputMode="numeric"
          value={draft.sortOrderText}
          disabled={busy}
          hint="整数（-10000 到 10000），数值越小排越前；相同时按工程短名排序。"
          error={fieldErrors.sortOrder}
          onChange={(event) => {
            setDraft((current) => ({ ...current, sortOrderText: event.target.value }));
            clearFieldError("sortOrder");
          }}
        />

        <div className="rounded-control border border-border bg-fill px-3.5 py-2.5">
          <Switch
            label="在大厅上架"
            hint="关闭后，普通用户与管理员都不会在 /apps 应用大厅看到该应用。"
            checked={draft.published}
            disabled={busy}
            onCheckedChange={(published) => setDraft((current) => ({ ...current, published }))}
          />
        </div>

        {submitFailure !== null ? (
          <Notice tone="error" title={submitFailure.title} requestId={submitFailure.requestId}>
            {submitFailure.detail}
          </Notice>
        ) : null}
      </form>
    </Dialog>
  );
}
