import { ConfirmButton, InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import type { Explanation } from "../../lib/failure.ts";
import {
  formatLiteratureTokenLimits,
  type IssuedLiteratureToken,
  type LiteratureToken,
} from "../../lib/literature.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { explainWave3Failure } from "../../lib/wave3-failure.ts";

export interface LiteratureTokenRowProps {
  token: LiteratureToken;
  projectName: string | undefined;
  onRotated: (issued: IssuedLiteratureToken) => void;
  onRevoked: (tokenId: string) => void;
  onSessionExpired: () => void;
}

const ROTATE_CONSEQUENCE =
  "轮换后旧令牌立即失效并返回 401，新 256 位明文令牌仅显示这一次，当前配额窗口计数保持不变。";
const REVOKE_CONSEQUENCE = "吊销后该令牌立即失效并返回 401，此前已归档入库的文献案卷记录不受影响。";

/**
 * 单枚外部信号源 `nx_lit_` 256 位 Bearer 令牌行（2026-12-11 T-0122，设计 3A §4.1 & 3B §5.2）。
 * 轮换与吊销均走 8 秒两步确认 ConfirmButton，零原生弹窗。
 */
export function LiteratureTokenRow({
  token,
  projectName,
  onRotated,
  onRevoked,
  onSessionExpired,
}: LiteratureTokenRowProps) {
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
      api.POST("/api/v1/literature/tokens/{tokenId}/rotate", {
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
    const explained = explainWave3Failure(res.failure, res.details);
    setFailure({ ...explained, title: `轮换失败：${explained.title}` });
  };

  const handleRevoke = async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRevokeArmed(false);
    setBusyAction("revoke");
    setFailure(null);

    const res = await callApi(() =>
      api.DELETE("/api/v1/literature/tokens/{tokenId}", {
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
    const explained = explainWave3Failure(res.failure, res.details);
    setFailure({ ...explained, title: `吊销失败：${explained.title}` });
  };

  return (
    <li
      aria-label={`信号源令牌 ${token.name}`}
      className="space-y-2.5 rounded-card border border-border bg-card p-3.5"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words font-medium text-foreground">{token.name}</span>
            <StatusBadge tone="neutral">{token.source}</StatusBadge>
            <InlineCode className="text-caption">{token.tokenPrefix}…</InlineCode>
            {projectName !== undefined ? (
              <span className="text-caption text-ink-2">默认工程：{projectName}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
            <span>{formatLiteratureTokenLimits(token)}</span>
            <span>
              {token.lastUsedAt === null
                ? "尚未使用"
                : `最近使用 ${formatLocalTime(token.lastUsedAt)}`}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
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
