import { Button, ConfirmButton, Notice, SelectInput } from "@nexus/ui-kit";
import { useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { absorbTargetLabel, type OidcLink } from "../../lib/oidc.ts";
import type { Account } from "../../lib/people.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

/** 并号两步确认的后果说明（设计 P1「界面设计」，规格 PA-21、PA-27）。 */
const ABSORB_CONSEQUENCE = "将把该 SSO 身份与所属用户组并入目标账号，原 JIT 账号会被删除";

export interface AbsorbAccountOutcome {
  source: Account;
  target: Account;
  movedGroupsCount: number;
}

export interface AbsorbAccountPanelProps {
  account: Account;
  links: readonly OidcLink[];
  targets: readonly Account[];
  onClose: () => void;
  onAbsorbed: (outcome: AbsorbAccountOutcome) => void;
  onUndeletable: (id: string) => void;
  onSessionExpired: () => void;
}

/**
 * 纯 OIDC JIT 账号的行内安全并号面板（规格 PA-21、PA-27，2026-12-07 W2-P1-FE）。
 * 选定目标账号后走两步确认（ConfirmButton 默认 8 秒无第二下自动复原），错误行内 Notice 常显。
 */
export function AbsorbAccountPanel({
  account,
  links,
  targets,
  onClose,
  onAbsorbed,
  onUndeletable,
  onSessionExpired,
}: AbsorbAccountPanelProps) {
  const [targetUserId, setTargetUserId] = useState<string>(() => targets[0]?.id ?? "");
  const [armed, setArmed] = useState(false);
  const [pending, setPending] = useState(false);
  const busy = useDelayedFlag(pending);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const inFlight = useRef(false);

  const selectedTarget = targets.find((candidate) => candidate.id === targetUserId) ?? targets[0];
  const selectedTargetId = selectedTarget?.id ?? "";
  const primaryLink = links[0];

  const absorb = async (): Promise<void> => {
    if (inFlight.current || selectedTarget === undefined) return;
    inFlight.current = true;
    setArmed(false);
    setFailure(null);
    setPending(true);
    const result = await callApi(() =>
      api.POST("/api/v1/identity/sso-absorb", {
        body: { sourceUserId: account.id, targetUserId: selectedTarget.id },
      }),
    );
    inFlight.current = false;
    setPending(false);
    if (result.ok) {
      onAbsorbed({
        source: account,
        target: selectedTarget,
        movedGroupsCount: result.data.movedGroupsCount,
      });
      return;
    }
    if (result.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    if (result.failure.code === "identity_user_has_projects") onUndeletable(account.id);
    setFailure(explainFailure(result.failure, result.details));
  };

  return (
    <div className="mt-3 space-y-3 rounded-card border border-border bg-fill p-4">
      <div className="space-y-1">
        <p className="text-ui font-medium text-foreground">
          将 <span className="font-mono">{account.username}</span> 并入已有账号
        </p>
        {primaryLink !== undefined ? (
          <p className="break-all text-caption text-ink-3">
            当前 SSO 绑定：{primaryLink.issuer} ·{" "}
            <span className="font-mono">{primaryLink.subject}</span>
          </p>
        ) : null}
      </div>
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}
      {targets.length === 0 ? (
        <>
          <Notice tone="info" title="没有可选的目标账号">
            其他账号已绑定同一身份中心的 SSO，或平台上还没有其他账号。
          </Notice>
          <div className="flex justify-end">
            <Button variant="ghost" size="sm" onClick={onClose}>
              收起
            </Button>
          </div>
        </>
      ) : (
        <>
          <SelectInput
            label="目标账号"
            value={selectedTargetId}
            disabled={pending}
            onChange={(event) => {
              setTargetUserId(event.target.value);
              setArmed(false);
              setFailure(null);
            }}
            hint="已排除源账号自身与同一身份中心下已绑定 SSO 的账号。"
          >
            {targets.map((target) => (
              <option key={target.id} value={target.id}>
                {absorbTargetLabel(target)}
              </option>
            ))}
          </SelectInput>
          {armed ? (
            <Notice tone="info" title="请再次确认并号">
              {ABSORB_CONSEQUENCE}。
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={pending} onClick={onClose}>
              取消
            </Button>
            {/* 切换目标账号时重挂确认钮，立刻清除针对旧目标的确认态与 8 秒计时。 */}
            <ConfirmButton
              key={selectedTargetId}
              variant="secondary"
              size="sm"
              disabled={pending}
              aria-busy={pending}
              confirmLabel="再点一次确认并入"
              confirmTitle={ABSORB_CONSEQUENCE}
              onArm={() => {
                setFailure(null);
                setArmed(true);
              }}
              onReset={() => setArmed(false)}
              onConfirm={() => void absorb()}
            >
              {busy ? "正在并入…" : "并入目标账号"}
            </ConfirmButton>
          </div>
        </>
      )}
    </div>
  );
}
