import { Button, CopyButton, Dialog, InlineCode, Notice } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { buildLiteratureIngestExample, type IssuedLiteratureToken } from "../../lib/literature.ts";
import type { Project } from "../../lib/projects.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { outcomeFailureOf } from "../../lib/wave3-failure.ts";
import { LiteratureTokenCreateForm } from "./token-create-form.tsx";
import { LiteratureTokenRow } from "./token-row.tsx";

export interface LiteratureTokensDrawerProps {
  projects: readonly Project[];
  projectNames: ReadonlyMap<string, string>;
  onClose: () => void;
  onSessionExpired: () => void;
}

interface RevealedSecret {
  kind: "created" | "rotated";
  name: string;
  source: string;
  secret: string;
}

/**
 * 系统管理员专属外部信号源 `nx_lit_` 256 位 Bearer 令牌管理右侧抽屉（2026-12-11 T-0122，设计 3A §4.1 & 3B §5.2）。
 * 首次签发与轮换在本地组件状态一次性展示明文令牌并附 CopyButton，绝不存入查询缓存或浏览器存储。
 */
export function LiteratureTokensDrawer({
  projects,
  projectNames,
  onClose,
  onSessionExpired,
}: LiteratureTokensDrawerProps) {
  const queryClient = useQueryClient();
  const tokensKey = ["literature", "tokens"];
  const listQuery = useEndpoint(tokensKey, () => api.GET("/api/v1/literature/tokens"));

  const [previewSource, setPreviewSource] = useState("kuma-bridge");
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);

  const refreshTokens = (): void => {
    void queryClient.invalidateQueries({ queryKey: tokensKey });
  };

  const handleIssued = (issued: IssuedLiteratureToken, kind: "created" | "rotated"): void => {
    setRevealed({
      kind,
      name: issued.token.name,
      source: issued.token.source,
      secret: issued.secret,
    });
    refreshTokens();
  };

  const listFailure = outcomeFailureOf(listQuery.data);
  const tokens = listQuery.data?.ok === true ? listQuery.data.data.tokens : undefined;
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const example = buildLiteratureIngestExample(origin, previewSource.trim() || "kuma-bridge");

  return (
    <Dialog
      title="外部信号源令牌"
      description="按信号源签发 nx_lit_ 前缀 256 位 Bearer 令牌，数据库仅保存不可逆 SHA-256 摘要"
      onClose={onClose}
      className="my-0 mr-0 ml-auto max-h-dvh max-w-xl p-2 sm:p-4"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="space-y-4">
        {revealed !== null ? (
          <Notice
            tone="success"
            title={
              revealed.kind === "created"
                ? "信号源令牌已签发：明文仅显示这一次"
                : "信号源令牌已轮换：明文仅显示这一次"
            }
          >
            <div className="space-y-2.5">
              <p>
                令牌「{revealed.name}」（信号源 {revealed.source}
                ）的完整明文只显示这一次，关掉后无法找回，请立即复制保存。
              </p>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <InlineCode
                  data-testid="literature-revealed-secret"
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

        <LiteratureTokenCreateForm
          projects={projects}
          onIssued={(issued) => handleIssued(issued, "created")}
          onSourcePreviewChange={setPreviewSource}
          onSessionExpired={onSessionExpired}
        />

        {listFailure !== null ? (
          <Notice
            tone="error"
            title={`令牌清单拉取失败：${listFailure.title}`}
            requestId={listFailure.requestId}
          >
            {listFailure.detail}
          </Notice>
        ) : null}

        {listQuery.isPending && tokens === undefined ? (
          <p className="text-ink-2">正在加载外部信号源令牌清单……</p>
        ) : null}

        {tokens !== undefined && tokens.length === 0 ? (
          <p className="text-ink-2">尚未签发外部信号源令牌。</p>
        ) : null}

        {tokens !== undefined && tokens.length > 0 ? (
          <ul aria-label="外部信号源令牌清单" className="space-y-2.5">
            {tokens.map((token) => (
              <LiteratureTokenRow
                key={token.id}
                token={token}
                projectName={
                  token.defaultProjectId !== null
                    ? projectNames.get(token.defaultProjectId)
                    : undefined
                }
                onRotated={(issued) => handleIssued(issued, "rotated")}
                onRevoked={refreshTokens}
                onSessionExpired={onSessionExpired}
              />
            ))}
          </ul>
        ) : null}

        <details className="rounded-control border border-border bg-fill px-3.5 py-2.5">
          <summary className="cursor-pointer select-none font-medium text-foreground">
            外部遥测信号入库接入示例
          </summary>
          <div className="mt-2.5 space-y-2 text-ink-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-caption text-ink-3">支持标准入口与 /api/event 兼容入口</span>
              <CopyButton value={example.curl} size="sm" label="复制示例" />
            </div>
            <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-control border border-border bg-card p-3 font-mono text-caption text-foreground">
              {example.curl}
            </pre>
          </div>
        </details>
      </div>
    </Dialog>
  );
}
