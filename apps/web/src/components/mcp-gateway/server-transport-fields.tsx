import {
  InlineCode,
  PasswordInput,
  StatusBadge,
  Switch,
  TextArea,
  TextInput,
  cn,
} from "@nexus/ui-kit";

/**
 * MCP 服务模态框传输协议与代持密钥字段组（2026-12-11 T-0128，设计 §7.1.2–§7.2；严守单文件 ≤ 300 行）。
 */

export function ServerTransportSelector({
  allowStdio,
  transport,
  saving,
  onSelect,
}: {
  allowStdio: boolean;
  transport: "http" | "stdio";
  saving: boolean;
  onSelect: (next: "http" | "stdio") => void;
}) {
  if (!allowStdio) {
    return (
      <div className="rounded-control border border-border bg-fill px-3 py-2 text-ink-2">
        传输协议固定为 <span className="font-medium text-foreground">HTTP JSON-RPC</span>
        （经双阶段 SSRF 校验与服务端密钥代持）。
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <span className="block font-medium">传输协议</span>
      <div
        role="group"
        aria-label="传输协议选择"
        className="grid grid-cols-1 gap-1 rounded-control bg-fill p-1 sm:grid-cols-2"
      >
        {(
          [
            { value: "http", label: "远端 HTTP JSON-RPC" },
            { value: "stdio", label: "本机 OpenHands 受控 stdio" },
          ] as const
        ).map((opt) => {
          const active = transport === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              disabled={saving}
              onClick={() => onSelect(opt.value)}
              className={cn(
                "flex h-9 items-center justify-center rounded-control px-3 text-ui outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                active
                  ? "border border-border bg-card font-medium text-foreground"
                  : "border border-transparent text-ink-2 hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ServerHttpFields({
  isEditing,
  hasSecret,
  secretMask,
  url,
  onUrlChange,
  authHeaderName,
  onAuthHeaderNameChange,
  secretDraft,
  onSecretDraftChange,
  clearSecret,
  onClearSecretChange,
  saving,
}: {
  isEditing: boolean;
  hasSecret: boolean;
  secretMask: string;
  url: string;
  onUrlChange: (v: string) => void;
  authHeaderName: string;
  onAuthHeaderNameChange: (v: string) => void;
  secretDraft: string;
  onSecretDraftChange: (v: string) => void;
  clearSecret: boolean;
  onClearSecretChange: (v: boolean) => void;
  saving: boolean;
}) {
  return (
    <>
      <TextInput
        label="远端 HTTP 端点 URL"
        placeholder="https://mcp.example.internal/rpc"
        value={url}
        onChange={(e) => onUrlChange(e.target.value)}
        disabled={saving}
      />
      <TextInput
        label="上游认证请求头名称（可选）"
        placeholder="Authorization"
        hint="留空且配置密钥时缺省使用 Authorization（自动补齐 Bearer 前缀）"
        value={authHeaderName}
        onChange={(e) => onAuthHeaderNameChange(e.target.value)}
        disabled={saving}
      />
      {isEditing ? (
        <div className="space-y-3 rounded-control border border-border bg-fill p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">当前代持密钥状态：</span>
            {hasSecret ? (
              <>
                <StatusBadge tone="ok">已配置代持密钥</StatusBadge>
                <InlineCode>{secretMask}</InlineCode>
              </>
            ) : (
              <StatusBadge tone="neutral">未配置密钥</StatusBadge>
            )}
          </div>
          {hasSecret ? (
            <Switch
              label="清除已存代持密钥"
              checked={clearSecret}
              onCheckedChange={(next) => {
                onClearSecretChange(next);
                if (next) onSecretDraftChange("");
              }}
              disabled={saving}
            />
          ) : null}
        </div>
      ) : null}
      {!clearSecret ? (
        <PasswordInput
          autoComplete="new-password"
          label={
            isEditing && hasSecret
              ? "替换上游代持密钥（留空保持原密钥不变）"
              : "上游代持认证密钥（可选）"
          }
          hint="服务端以 AES-256-GCM 加密存储并转发时内存代填，外部客户端零明文暴露"
          value={secretDraft}
          onChange={(e) => onSecretDraftChange(e.target.value)}
          disabled={saving}
        />
      ) : null}
    </>
  );
}

export function ServerStdioFields({
  command,
  onCommandChange,
  argsText,
  onArgsTextChange,
  envNamesText,
  onEnvNamesTextChange,
  saving,
}: {
  command: string;
  onCommandChange: (v: string) => void;
  argsText: string;
  onArgsTextChange: (v: string) => void;
  envNamesText: string;
  onEnvNamesTextChange: (v: string) => void;
  saving: boolean;
}) {
  return (
    <>
      <TextInput
        label="启动命令（command）"
        placeholder="例如：node"
        value={command}
        onChange={(e) => onCommandChange(e.target.value)}
        disabled={saving}
      />
      <TextArea
        label="命令参数（每行一项，可选）"
        rows={3}
        className="font-mono text-caption"
        value={argsText}
        onChange={(e) => onArgsTextChange(e.target.value)}
        disabled={saving}
      />
      <TextInput
        label="透传环境变量名白名单（逗号分隔，可选）"
        placeholder="例如：TOOL_API_KEY, EXTRA_ENDPOINT"
        hint="仅允许大写环境变量名（禁以 NEXUS_ 开头），仅对本机 OpenHands 会话注入"
        value={envNamesText}
        onChange={(e) => onEnvNamesTextChange(e.target.value)}
        disabled={saving}
      />
    </>
  );
}
