import { Button, CopyButton, InlineCode, Notice, Panel } from "@nexus/ui-kit";
import { KeyRound, Plus } from "lucide-react";
import { useState } from "react";
import type { AiGatewayApp, AiGatewayRoute } from "../../lib/ai-gateway.ts";
import { useAiGatewayAppsUsage } from "../../lib/use-ai-gateway.ts";
import { AppIssueDialog } from "./app-issue-dialog.tsx";
import { AppRow } from "./app-row.tsx";
import { UsageSection } from "./usage-section.tsx";

export interface AppsTabProps {
  routes: readonly AiGatewayRoute[];
}

interface RevealedToken {
  kind: "created" | "rotated";
  appSlug: string;
  displayName: string;
  token: string;
}

/**
 * 「应用与用量」页签（规格 GW-25..GW-31、GW-49..GW-54，2026-12-07 W2-P5-FE）。
 * 签发或轮换成功后通过顶部常显 Notice 仅展示一次明文令牌（纯组件本地状态，刷新即消）。
 */
export function AppsTab({ routes }: AppsTabProps) {
  const appsUsage = useAiGatewayAppsUsage();
  const [issueOpen, setIssueOpen] = useState(false);
  const [revealed, setRevealed] = useState<RevealedToken | null>(null);

  const reveal = (kind: "created" | "rotated", res: { app: AiGatewayApp; token: string }): void => {
    setRevealed({
      kind,
      appSlug: res.app.appSlug,
      displayName: res.app.displayName,
      token: res.token,
    });
  };

  return (
    <div className="space-y-4">
      <Panel
        title="应用令牌与日配额"
        icon={<KeyRound />}
        actions={
          <Button size="sm" onClick={() => setIssueOpen(true)}>
            <Plus />
            签发应用令牌
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-ui text-ink-2">
            为托管应用或内部服务签发独立 Bearer 令牌，并按 UTC 自然日控制每日总令牌上限。
          </p>

          {revealed !== null ? (
            <Notice
              tone="success"
              title={
                revealed.kind === "created"
                  ? "应用令牌已签发：明文仅显示一次"
                  : "应用令牌已轮换：明文仅显示一次"
              }
            >
              <div className="space-y-2">
                <p>
                  应用「{revealed.displayName}」（<InlineCode>{revealed.appSlug}</InlineCode>
                  ）的新令牌仅显示一次，离开或刷新后不可再查看，请立即妥善保存。
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <InlineCode
                    data-testid="ai-gateway-revealed-token"
                    className="max-w-full whitespace-normal break-all"
                  >
                    {revealed.token}
                  </InlineCode>
                  <CopyButton value={revealed.token} size="sm" label="复制令牌" />
                  <Button variant="ghost" size="sm" onClick={() => setRevealed(null)}>
                    我记下了
                  </Button>
                </div>
              </div>
            </Notice>
          ) : null}

          {appsUsage.appsFailure !== null ? (
            <Notice
              tone="error"
              title={`应用列表拉取失败：${appsUsage.appsFailure.explanation.title}`}
              requestId={appsUsage.appsFailure.requestId}
            >
              {appsUsage.appsFailure.explanation.detail}
            </Notice>
          ) : null}

          {appsUsage.apps === undefined ? (
            appsUsage.appsPending ? (
              <p className="text-ui text-ink-2">正在加载应用列表……</p>
            ) : null
          ) : appsUsage.apps.length === 0 ? (
            <p className="text-ui text-ink-2">
              尚未签发任何应用令牌。点击右上角「签发应用令牌」为应用生成凭据。
            </p>
          ) : (
            <ul className="space-y-3" aria-label="已登记应用列表">
              {appsUsage.apps.map((app) => (
                <AppRow
                  key={app.id}
                  app={app}
                  onUpdate={appsUsage.updateApp}
                  onRotate={appsUsage.rotateAppToken}
                  onRevoke={appsUsage.revokeApp}
                  onRotated={(res) => reveal("rotated", res)}
                />
              ))}
            </ul>
          )}
        </div>
      </Panel>

      <UsageSection appsUsage={appsUsage} routes={routes} />

      {issueOpen ? (
        <AppIssueDialog
          projects={appsUsage.projects}
          existingSlugs={appsUsage.apps?.map((a) => a.appSlug) ?? []}
          onClose={() => setIssueOpen(false)}
          onCreate={appsUsage.createApp}
          onIssued={(res) => reveal("created", res)}
        />
      ) : null}
    </div>
  );
}
