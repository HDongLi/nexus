import { Button, CopyButton, InlineCode, ItemList, Notice, Panel } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type Outcome } from "../../lib/api.ts";
import {
  SHOWN_ONCE_TEXT,
  appTaskTokensKey,
  buildAppTasksExample,
  explainAppTasksFailure,
  prependToken,
  replaceToken,
  withoutToken,
  type AppTaskToken,
  type AppTaskTokenList,
  type IssuedAppTaskToken,
} from "../../lib/app-tasks.ts";
import type { Explanation } from "../../lib/failure.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { TokenFormDialog } from "./token-form-dialog.tsx";
import { TokenRow } from "./token-row.tsx";

export interface AppTasksTokensPanelProps {
  projectId: string;
}

interface RevealedSecret {
  kind: "created" | "rotated";
  tokenId: string;
  name: string;
  secret: string;
}

/**
 * 工程详情页「应用任务投递令牌」管理面板（规格 AT-18，设计 P4，2026-12-07 W3-P4-FE）。
 * 仅在管理员且非纯生产部署面（faceMode !== "prod"）时由路由挂载，非管理员零请求。
 * 一次性明文 secret 仅存组件本地状态，绝不写入 React Query 缓存、localStorage 或 sessionStorage。
 */
export function AppTasksTokensPanel({ projectId }: AppTasksTokensPanelProps) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const queryKey = appTaskTokensKey(projectId);
  const list = useEndpoint(queryKey, () =>
    api.GET("/api/v1/app-tasks/tokens", { params: { query: { projectId } } }),
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [editingToken, setEditingToken] = useState<AppTaskToken | null>(null);
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);

  // 切换工程时立即清空内存中的一次性明文与弹窗状态，防止跨工程残留。
  useEffect(() => {
    setCreateOpen(false);
    setEditingToken(null);
    setRevealed(null);
  }, [projectId]);

  const writeList = (update: (tokens: AppTaskToken[]) => AppTaskToken[]): void => {
    queryClient.setQueryData<Outcome<AppTaskTokenList>>(queryKey, (old) => {
      if (old === undefined || !old.ok) return old;
      return { ok: true, data: { tokens: update(old.data.tokens) } };
    });
  };

  const refreshList = (): void => {
    void queryClient.invalidateQueries({ queryKey });
  };

  const handleIssued = (issued: IssuedAppTaskToken): void => {
    // 立即拆离 secret：只有 11 键元数据进 Query 缓存，明文仅留组件 state 展示一次（AT-04、AT-18）。
    setRevealed({
      kind: "created",
      tokenId: issued.token.id,
      name: issued.token.name,
      secret: issued.secret,
    });
    writeList((current) => prependToken(current, issued.token));
    refreshList();
  };

  const handleUpdated = (token: AppTaskToken): void => {
    writeList((current) => replaceToken(current, token));
    setRevealed((prev) =>
      prev !== null && prev.tokenId === token.id ? { ...prev, name: token.name } : prev,
    );
    refreshList();
  };

  const handleRotated = (issued: IssuedAppTaskToken): void => {
    setRevealed({
      kind: "rotated",
      tokenId: issued.token.id,
      name: issued.token.name,
      secret: issued.secret,
    });
    writeList((current) => replaceToken(current, issued.token));
    refreshList();
  };

  const handleRevoked = (tokenId: string): void => {
    setRevealed((prev) => (prev !== null && prev.tokenId === tokenId ? null : prev));
    writeList((current) => withoutToken(current, tokenId));
    refreshList();
  };

  const handleSessionExpired = (): void => {
    setRevealed(null);
    setCreateOpen(false);
    setEditingToken(null);
    expire();
  };

  const listFailure: Explanation | null =
    list.data !== undefined && !list.data.ok
      ? explainAppTasksFailure(list.data.failure, list.data.details)
      : null;
  const tokens = list.data?.ok === true ? list.data.data.tokens : undefined;
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const example = buildAppTasksExample(origin);

  return (
    <>
      <Panel
        title="应用任务投递令牌"
        icon={<KeyRound />}
        aria-label="应用任务投递令牌"
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus />
            签发令牌
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-ink-2">
            为已部署的托管应用或自动化服务签发独立 Bearer 令牌，直接向本工程任务队列投递任务。
          </p>

          {revealed !== null ? (
            <Notice
              tone="success"
              title={
                revealed.kind === "created"
                  ? "应用任务令牌已签发：明文仅显示这一次"
                  : "应用任务令牌已轮换：明文仅显示这一次"
              }
            >
              <div className="space-y-2.5">
                <p>
                  令牌「{revealed.name}」的{SHOWN_ONCE_TEXT}，请立即复制保存。
                </p>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <InlineCode
                    data-testid="app-tasks-revealed-secret"
                    className="max-w-full whitespace-normal break-all"
                  >
                    {revealed.secret}
                  </InlineCode>
                  <CopyButton value={revealed.secret} size="sm" label="复制令牌" />
                  <Button variant="secondary" size="sm" onClick={() => setRevealed(null)}>
                    我已保存，收起
                  </Button>
                </div>
              </div>
            </Notice>
          ) : null}

          {listFailure !== null ? (
            <Notice
              tone="error"
              title={`令牌清单拉取失败：${listFailure.title}`}
              requestId={listFailure.requestId}
            >
              {listFailure.detail}
            </Notice>
          ) : null}

          {list.isPending ? <p className="text-ink-2">正在加载令牌清单……</p> : null}

          {tokens !== undefined && tokens.length === 0 ? (
            <p className="text-ink-2">
              本工程尚未签发应用任务令牌。点击右上角「签发令牌」创建第一枚凭据。
            </p>
          ) : null}

          {tokens !== undefined && tokens.length > 0 ? (
            <ItemList aria-label="应用任务令牌清单" className="space-y-2.5">
              {tokens.map((token) => (
                <TokenRow
                  key={token.id}
                  token={token}
                  onEdit={(item) => setEditingToken(item)}
                  onRotated={handleRotated}
                  onRevoked={handleRevoked}
                  onSessionExpired={handleSessionExpired}
                />
              ))}
            </ItemList>
          ) : null}

          <details className="rounded-control border border-border bg-fill px-4 py-3">
            <summary className="cursor-pointer select-none font-medium text-foreground">
              接入示例
            </summary>
            <div className="mt-3 space-y-3 text-ui text-ink-2">
              <p>
                托管应用持令牌向以下地址发起请求即可入队（目标工程由令牌唯一决定，默认优先级为{" "}
                <InlineCode>low</InlineCode>）：
              </p>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <InlineCode className="max-w-full whitespace-normal break-all">
                  {example.endpointLine}
                </InlineCode>
                <CopyButton value={example.url} size="sm" label="复制地址" />
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-caption font-medium text-ink-3">认证头</span>
                <InlineCode className="max-w-full whitespace-normal break-all">
                  {example.authHeader}
                </InlineCode>
              </div>
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-caption font-medium text-ink-3">最小 JSON 示例</span>
                  <CopyButton value={example.curlSnippet} size="sm" label="复制示例" />
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-control border border-border bg-card p-3 font-mono text-caption text-foreground">
                  {example.jsonBody}
                </pre>
              </div>
            </div>
          </details>
        </div>
      </Panel>

      {createOpen ? (
        <TokenFormDialog
          projectId={projectId}
          onClose={() => setCreateOpen(false)}
          onIssued={handleIssued}
          onSessionExpired={handleSessionExpired}
        />
      ) : null}

      {editingToken !== null ? (
        <TokenFormDialog
          projectId={projectId}
          editing={editingToken}
          onClose={() => setEditingToken(null)}
          onUpdated={handleUpdated}
          onSessionExpired={handleSessionExpired}
        />
      ) : null}
    </>
  );
}
