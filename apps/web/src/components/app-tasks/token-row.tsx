import { Button, ConfirmButton, InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import {
  NEVER_USED_TEXT,
  explainAppTasksFailure,
  formatTokenLimits,
  formatTokenPrefix,
  isDailyLimitReached,
  type AppTaskToken,
  type IssuedAppTaskToken,
} from "../../lib/app-tasks.ts";
import type { Explanation } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface TokenRowProps {
  token: AppTaskToken;
  onEdit: (token: AppTaskToken) => void;
  onRotated: (issued: IssuedAppTaskToken) => void;
  onRevoked: (tokenId: string) => void;
  onSessionExpired: () => void;
}

const ROTATE_CONSEQUENCE =
  "轮换后旧令牌立即失效并返回 401，新明文仅显示这一次，当前窗口已用计数保持不变。";
const REVOKE_CONSEQUENCE = "吊销后该令牌立即失效并返回 401，此前已入队的历史任务不受影响。";

/**
 * 单个应用任务投递令牌行（规格 AT-07、AT-08、AT-18，设计 P4，2026-12-07 W3-P4-FE）。
 * 展示名称、前缀掩码、限频与今日用量摘要、最近使用时间；编辑走弹窗，轮换与吊销均走 ConfirmButton 8 秒两步确认。
 */
export function TokenRow({ token, onEdit, onRotated, onRevoked, onSessionExpired }: TokenRowProps) {
  const [busyAction, setBusyAction] = useState<"rotate" | "revoke" | null>(null);
  const [rotateArmed, setRotateArmed] = useState(false);
  const [revokeArmed, setRevokeArmed] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const locked = busyAction !== null;

  const handleRotate = async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRotateArmed(false);
    setBusyAction("rotate");
    setFailure(null);

    const res = await callApi(() =>
      api.POST("/api/v1/app-tasks/tokens/{tokenId}/rotate", {
        params: { path: { tokenId: token.id } },
      }),
    );
    inFlight.current = false;
    if (!mounted.current) return;
    setBusyAction(null);

    if (res.ok) {
      onRotated(res.data);
      return;
    }
    if (res.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    const explained = explainAppTasksFailure(res.failure, res.details);
    setFailure({
      ...explained,
      title: `轮换失败：${explained.title}`,
    });
  };

  const handleRevoke = async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRevokeArmed(false);
    setBusyAction("revoke");
    setFailure(null);

    const res = await callApi(() =>
      api.DELETE("/api/v1/app-tasks/tokens/{tokenId}", {
        params: { path: { tokenId: token.id } },
      }),
    );
    inFlight.current = false;
    if (!mounted.current) return;
    setBusyAction(null);

    if (res.ok) {
      onRevoked(token.id);
      return;
    }
    if (res.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    const explained = explainAppTasksFailure(res.failure, res.details);
    setFailure({
      ...explained,
      title: `吊销失败：${explained.title}`,
    });
  };

  return (
    <li
      aria-label={`应用任务令牌 ${token.name}`}
      className="space-y-2.5 rounded-card border border-border bg-card p-3.5"
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words font-medium text-foreground">{token.name}</span>
            <InlineCode className="text-caption">{formatTokenPrefix(token.tokenPrefix)}</InlineCode>
            {isDailyLimitReached(token) ? <StatusBadge tone="warn">今日已满</StatusBadge> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption tabular-nums text-ink-3">
            <span>{formatTokenLimits(token)}</span>
            <span>
              {token.lastUsedAt === null ? (
                NEVER_USED_TEXT
              ) : (
                <>
                  最近使用{" "}
                  <time dateTime={token.lastUsedAt} title={token.lastUsedAt} className="font-mono">
                    {formatLocalTime(token.lastUsedAt)}
                  </time>
                </>
              )}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" disabled={locked} onClick={() => onEdit(token)}>
            编辑
          </Button>
          <ConfirmButton
            variant="secondary"
            size="sm"
            disabled={locked}
            aria-busy={busyAction === "rotate"}
            confirmLabel="再点一次确认轮换"
            confirmTitle={ROTATE_CONSEQUENCE}
            onArm={() => {
              setRotateArmed(true);
              setFailure(null);
            }}
            onReset={() => setRotateArmed(false)}
            onConfirm={() => void handleRotate()}
          >
            {busyAction === "rotate" ? "正在轮换…" : "轮换"}
          </ConfirmButton>
          <ConfirmButton
            size="sm"
            // 红字只在平时给；进入确认态后 ConfirmButton 切为 destructive 变体，避免覆盖其前景色。
            {...(revokeArmed ? {} : { className: "text-destructive" })}
            disabled={locked}
            aria-busy={busyAction === "revoke"}
            confirmLabel="再点一次确认吊销"
            confirmTitle={REVOKE_CONSEQUENCE}
            onArm={() => {
              setRevokeArmed(true);
              setFailure(null);
            }}
            onReset={() => setRevokeArmed(false)}
            onConfirm={() => void handleRevoke()}
          >
            {busyAction === "revoke" ? "正在吊销…" : "吊销"}
          </ConfirmButton>
        </div>
      </div>

      {rotateArmed ? (
        <Notice tone="info" title="轮换令牌之前">
          {ROTATE_CONSEQUENCE}
        </Notice>
      ) : null}

      {revokeArmed ? (
        <Notice tone="info" title="吊销令牌之前">
          {REVOKE_CONSEQUENCE}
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
