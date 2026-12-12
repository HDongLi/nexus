import {
  Button,
  ConfirmButton,
  CopyButton,
  InlineCode,
  Notice,
  Panel,
  SelectInput,
  StatusBadge,
  TextInput,
} from "@nexus/ui-kit";
import { KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  TOKEN_EXPIRY_PRESETS,
  buildMcpServersJsonSnippet,
  parseTokenIssueDraft,
  type CreateTokenBody,
  type IssuedMcpGatewayToken,
  type McpGatewayToken,
  type TokenExpiryPreset,
} from "../../lib/mcp-gateway.ts";
import { formatLocalTime } from "../../lib/time.ts";

/**
 * 区块三 · 外部自带 AI（BYOA）网关令牌签发、一次性明文与 mcpServers JSON 一键复制及两步吊销（2026-12-11 T-0128；严守 ≤ 300 行）。
 */

export function ProjectTokensPanel({
  projectId,
  projectSlug,
  tokens,
  tokensFailure,
  onIssueToken,
  onRevokeToken,
}: {
  projectId: string;
  projectSlug: string;
  tokens: readonly McpGatewayToken[];
  tokensFailure: Explanation | null;
  onIssueToken: (
    projectId: string,
    body: CreateTokenBody,
  ) => Promise<{ ok: true; data: IssuedMcpGatewayToken } | { ok: false; failure: Explanation }>;
  onRevokeToken: (projectId: string, tokenId: string) => Promise<Explanation | null>;
}) {
  const [name, setName] = useState("");
  const [rateLimitInput, setRateLimitInput] = useState("60");
  const [expiryPreset, setExpiryPreset] = useState<TokenExpiryPreset>("30d");
  const [issuing, setIssuing] = useState(false);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);
  const [justIssued, setJustIssued] = useState<IssuedMcpGatewayToken | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const prefilledSnippet =
    justIssued !== null
      ? buildMcpServersJsonSnippet({
          origin,
          projectSlug,
          tokenSecret: justIssued.secret,
        })
      : null;
  const placeholderSnippet = buildMcpServersJsonSnippet({
    origin,
    projectSlug,
    tokenSecret: null,
  });

  const handleIssue = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const parsed = parseTokenIssueDraft({ name, rateLimitInput, expiryPreset });
    if (!parsed.ok) {
      setActionFailure({ title: "表单内容未通过校验", detail: parsed.message });
      return;
    }
    setIssuing(true);
    setActionFailure(null);
    const res = await onIssueToken(projectId, parsed.value);
    setIssuing(false);
    if (!res.ok) {
      setActionFailure(res.failure);
      return;
    }
    setJustIssued(res.data);
    setName("");
  };

  const handleRevoke = async (tokenId: string): Promise<void> => {
    setRevokingId(tokenId);
    setActionFailure(null);
    const err = await onRevokeToken(projectId, tokenId);
    setRevokingId(null);
    if (err !== null) {
      setActionFailure(err);
      return;
    }
    if (justIssued?.token.id === tokenId) setJustIssued(null);
  };

  const failure = actionFailure ?? tokensFailure;

  return (
    <Panel
      title="外部自带 AI（BYOA）网关令牌与一键接入配置"
      icon={<KeyRound />}
      aria-label="外部自带 AI 网关令牌"
      bodyClassName="space-y-5 p-5"
    >
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      <form
        onSubmit={(e) => void handleIssue(e)}
        className="grid grid-cols-1 gap-3 rounded-card border border-border p-4 sm:grid-cols-2 lg:grid-cols-4 lg:items-end"
      >
        <TextInput
          label="令牌名称"
          placeholder="例如：本地 IDE 客户端"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={issuing}
        />
        <TextInput
          label="每分钟限频"
          type="number"
          min={1}
          max={1000}
          value={rateLimitInput}
          onChange={(e) => setRateLimitInput(e.target.value)}
          disabled={issuing}
        />
        <SelectInput
          label="有效期"
          value={expiryPreset}
          onChange={(e) => setExpiryPreset(e.target.value as TokenExpiryPreset)}
          disabled={issuing}
        >
          {TOKEN_EXPIRY_PRESETS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </SelectInput>
        <div>
          <Button type="submit" disabled={issuing} className="w-full">
            {issuing ? "签发中…" : "签发网关令牌"}
          </Button>
        </div>
      </form>

      {justIssued !== null && prefilledSnippet !== null ? (
        <div
          role="region"
          aria-label="一次性令牌明文揭示卡"
          className="space-y-3 rounded-card border border-border bg-fill p-4"
        >
          <Notice tone="success" title="网关令牌已签发（明文仅本次显示一次）">
            请立即复制保存下方令牌或直接复制已预填明文的 mcpServers
            接入配置；关闭后平台仅保留散列摘要，无法再次查看明文。
          </Notice>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <code
              aria-label="一次性令牌明文"
              className="block min-w-0 break-all rounded-control border border-border bg-card px-3 py-2 font-mono text-caption text-foreground"
            >
              {justIssued.secret}
            </code>
            <CopyButton size="sm" value={justIssued.secret} label="复制令牌明文" />
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                标准 mcpServers 接入配置（已预填本次令牌）
              </span>
              <CopyButton size="sm" value={prefilledSnippet} label="复制 mcpServers 配置" />
            </div>
            <pre
              aria-label="标准 mcpServers 配置片段"
              className="max-w-full overflow-x-auto rounded-control border border-border bg-card p-3 font-mono text-caption text-foreground"
            >
              {prefilledSnippet}
            </pre>
          </div>

          <div className="flex justify-end">
            <Button variant="secondary" size="sm" onClick={() => setJustIssued(null)}>
              我已保存，关闭明文揭示
            </Button>
          </div>
        </div>
      ) : (
        <div
          role="region"
          aria-label="标准 mcpServers 接入配置模板"
          className="space-y-2 rounded-card border border-border p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">标准 mcpServers 接入配置模板</span>
            <CopyButton size="sm" value={placeholderSnippet} label="复制配置模板" />
          </div>
          <p className="text-ink-2">
            将此片段填入本地 IDE 或命令行 MCP 客户端配置，并替换已签发的本工程网关令牌。
          </p>
          <pre
            aria-label="标准 mcpServers 配置片段"
            className="max-w-full overflow-x-auto rounded-control bg-fill p-3 font-mono text-caption text-foreground"
          >
            {placeholderSnippet}
          </pre>
        </div>
      )}

      <div className="space-y-2.5">
        <h3 className="font-medium text-foreground">已签发令牌清单</h3>
        {tokens.length === 0 ? (
          <p className="text-ink-2">本工程尚未签发外部 AI 接入令牌。</p>
        ) : (
          <ul aria-label="已签发网关令牌清单" className="space-y-2.5">
            {tokens.map((tok) => (
              <li
                key={tok.id}
                className="flex flex-col gap-3 rounded-card border border-border p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{tok.name}</span>
                    <InlineCode>{tok.tokenPrefix}…</InlineCode>
                    <StatusBadge tone={tok.expired ? "fail" : "ok"}>
                      {tok.expired ? "已过期" : "有效"}
                    </StatusBadge>
                    <span className="text-caption text-ink-3">
                      限频 {String(tok.rateLimitPerMinute)} 次/分钟
                    </span>
                  </div>
                  <p className="text-caption text-ink-3">
                    创建：{formatLocalTime(tok.createdAt)} · 到期：
                    {tok.expiresAt === null ? "永不过期" : formatLocalTime(tok.expiresAt)} ·
                    最近调用：
                    {tok.lastUsedAt === null ? "尚未使用" : formatLocalTime(tok.lastUsedAt)}
                  </p>
                </div>
                <div className="flex shrink-0 items-center">
                  <ConfirmButton
                    variant="secondary"
                    size="sm"
                    confirmLabel="确认吊销"
                    confirmTitle="吊销后持该令牌的客户端立即返回 401"
                    disabled={revokingId === tok.id}
                    onConfirm={() => void handleRevoke(tok.id)}
                  >
                    吊销
                  </ConfirmButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}
