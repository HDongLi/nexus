import { Button, ConfirmButton, InlineCode, Notice, TextInput } from "@nexus/ui-kit";
import { useEffect, useState, type FormEvent } from "react";
import {
  formatTokenCount,
  type AiGatewayApp,
  type UpdateAiGatewayAppBody,
} from "../../lib/ai-gateway.ts";
import type { Outcome } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface AppRowProps {
  app: AiGatewayApp;
  onUpdate: (appId: string, body: UpdateAiGatewayAppBody) => Promise<Outcome<unknown> | null>;
  onRotate: (appId: string) => Promise<Outcome<{ app: AiGatewayApp; token: string }> | null>;
  onRevoke: (appId: string) => Promise<Outcome<unknown> | null>;
  onRotated: (result: { app: AiGatewayApp; token: string }) => void;
}

/**
 * 单个应用令牌行（规格 GW-26..GW-28、GW-53、GW-54，2026-12-07 W2-P5-FE）。
 * 展示掩码前缀、今日已用次数与令牌数、日配额行内编辑，以及两步轮换与吊销确认钮。
 */
export function AppRow({ app, onUpdate, onRotate, onRevoke, onRotated }: AppRowProps) {
  const initialQuota = app.quotaDaily === null ? "" : String(app.quotaDaily);
  const [quotaText, setQuotaText] = useState(initialQuota);
  const [quotaError, setQuotaError] = useState<string | undefined>(undefined);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [rotateArmed, setRotateArmed] = useState(false);
  const [revokeArmed, setRevokeArmed] = useState(false);
  const [busyAction, setBusyAction] = useState<"quota" | "rotate" | "revoke" | null>(null);

  useEffect(() => {
    setQuotaText(app.quotaDaily === null ? "" : String(app.quotaDaily));
    setQuotaError(undefined);
  }, [app.id, app.quotaDaily, app.updatedAt]);

  const dirty = quotaText.trim() !== initialQuota;
  const locked = busyAction !== null;

  const saveQuota = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (locked || !dirty) return;
    const trimmed = quotaText.trim();
    let quotaDaily: number | null = null;
    if (trimmed !== "") {
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000_000) {
        setQuotaError("日配额须为 1 到 1,000,000,000 的整数，或留空表示不限");
        return;
      }
      quotaDaily = parsed;
    }
    setBusyAction("quota");
    setQuotaError(undefined);
    setFailure(null);
    setSavedNote(null);
    const res = await onUpdate(app.id, { quotaDaily });
    setBusyAction(null);
    if (res === null) return;
    if (res.ok) {
      setSavedNote(
        quotaDaily === null
          ? "已改为不限日配额。"
          : `已更新日配额为 ${formatTokenCount(quotaDaily)} tok。`,
      );
      return;
    }
    setFailure(explainFailure(res.failure, res.details));
  };

  const handleRotate = async (): Promise<void> => {
    if (locked) return;
    setRotateArmed(false);
    setBusyAction("rotate");
    setFailure(null);
    setSavedNote(null);
    const res = await onRotate(app.id);
    setBusyAction(null);
    if (res === null) return;
    if (res.ok) {
      onRotated(res.data);
      return;
    }
    setFailure(explainFailure(res.failure, res.details));
  };

  const handleRevoke = async (): Promise<void> => {
    if (locked) return;
    setRevokeArmed(false);
    setBusyAction("revoke");
    setFailure(null);
    const res = await onRevoke(app.id);
    setBusyAction(null);
    if (res === null) return;
    if (!res.ok) setFailure(explainFailure(res.failure, res.details));
  };

  return (
    <li
      aria-label={`应用 ${app.appSlug}`}
      className="rounded-card border border-border bg-card p-4 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">{app.displayName}</span>
            <InlineCode>{app.appSlug}</InlineCode>
            <InlineCode className="text-caption">{app.tokenPrefix}…</InlineCode>
          </div>
          <p className="text-caption tabular-nums text-ink-2">
            今日已用 {String(app.callsToday)} 次 · {formatTokenCount(app.tokensUsedToday)} tok
            {app.quotaDaily !== null
              ? ` / 上限 ${formatTokenCount(app.quotaDaily)} tok`
              : " / 不限"}
            {" · "}
            {app.lastUsedAt !== null ? `最近调用 ${formatLocalTime(app.lastUsedAt)}` : "尚未使用"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ConfirmButton
            variant="secondary"
            size="sm"
            disabled={locked}
            confirmLabel="再点一次确认轮换"
            confirmTitle="轮换后旧令牌立即失效，新明文令牌仅显示一次"
            onArm={() => setRotateArmed(true)}
            onReset={() => setRotateArmed(false)}
            onConfirm={() => void handleRotate()}
          >
            轮换
          </ConfirmButton>
          <ConfirmButton
            size="sm"
            {...(revokeArmed ? {} : { className: "text-destructive" })}
            disabled={locked}
            confirmLabel="再点一次确认吊销"
            confirmTitle="吊销后令牌立即失效，历史用量账本会保留"
            onArm={() => setRevokeArmed(true)}
            onReset={() => setRevokeArmed(false)}
            onConfirm={() => void handleRevoke()}
          >
            吊销
          </ConfirmButton>
        </div>
      </div>

      <form
        className="flex flex-wrap items-end gap-2"
        noValidate
        onSubmit={(e) => void saveQuota(e)}
      >
        <div className="min-w-0 flex-1">
          <TextInput
            label="日配额（留空=不限）"
            placeholder="不限"
            inputMode="numeric"
            autoComplete="off"
            value={quotaText}
            onChange={(e) => {
              setQuotaText(e.target.value);
              setQuotaError(undefined);
              setSavedNote(null);
            }}
            disabled={locked}
            error={quotaError}
          />
        </div>
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          disabled={locked || !dirty}
          aria-busy={busyAction === "quota"}
          className="h-9"
        >
          {busyAction === "quota" ? "正在保存…" : "保存配额"}
        </Button>
      </form>

      {rotateArmed ? (
        <Notice tone="info" title="轮换令牌之前">
          确认轮换「{app.appSlug}」的令牌吗？旧令牌会立即返回 401，新令牌明文仅展示一次。
        </Notice>
      ) : null}

      {revokeArmed ? (
        <Notice tone="info" title="吊销令牌之前">
          确认吊销「{app.appSlug}」的令牌吗？吊销后该令牌立即失效，历史用量记录保留可查。
        </Notice>
      ) : null}

      {savedNote !== null ? (
        <Notice tone="success" title="配额已更新">
          {savedNote}
        </Notice>
      ) : null}

      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}
    </li>
  );
}
