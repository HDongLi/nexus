import { Button, Dialog, Notice, Switch, TextInput } from "@nexus/ui-kit";
import { useState, type FormEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  splitEnvNamesList,
  splitLinesList,
  validateGatewaySlug,
  type McpTargetObjectType,
  type McpToolMutability,
} from "../../lib/mcp-gateway.ts";
import { MutabilityAndTargetFields } from "./mutability-fields.tsx";
import {
  ServerHttpFields,
  ServerStdioFields,
  ServerTransportSelector,
} from "./server-transport-fields.tsx";

/**
 * MCP 服务新建/编辑模态框（2026-12-11 T-0128，设计 §7.1.2–§7.2；严守单文件 ≤ 300 行）：
 * - `allowStdio === false`（工程级）：固定 HTTP JSON-RPC，零 stdio 选项；
 * - `allowStdio === true`（系统管理员全局目录）：支持 HTTP 与本机受控 stdio。
 */

export interface ServerInitialValues {
  slug: string;
  title: string;
  description: string;
  transport: "http" | "stdio";
  url: string;
  authHeaderName: string;
  hasSecret: boolean;
  secretMask: string;
  command: string;
  args: readonly string[];
  envNames: readonly string[];
  mutability: McpToolMutability;
  targetObjectTypes: readonly McpTargetObjectType[];
  enabled: boolean;
}

export interface ServerDraftPayload {
  slug: string;
  title: string;
  description: string;
  transport: "http" | "stdio";
  url?: string;
  authHeaderName?: string;
  secretValue?: string | null;
  command?: string;
  args?: string[];
  envNames?: string[];
  mutability: McpToolMutability;
  targetObjectTypes: McpTargetObjectType[];
  enabled: boolean;
}

export function ServerEditorDialog({
  dialogTitle,
  dialogDescription,
  allowStdio,
  initial,
  onSave,
  onClose,
}: {
  dialogTitle: string;
  dialogDescription: string;
  allowStdio: boolean;
  initial?: ServerInitialValues | undefined;
  onSave: (payload: ServerDraftPayload) => Promise<Explanation | null>;
  onClose: () => void;
}) {
  const isEditing = initial !== undefined;
  const [slug, setSlug] = useState(initial?.slug ?? "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [transport, setTransport] = useState<"http" | "stdio">(
    allowStdio ? (initial?.transport ?? "http") : "http",
  );
  const [url, setUrl] = useState(initial?.url ?? "");
  const [authHeaderName, setAuthHeaderName] = useState(initial?.authHeaderName ?? "");
  const [secretDraft, setSecretDraft] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argsText, setArgsText] = useState((initial?.args ?? []).join("\n"));
  const [envNamesText, setEnvNamesText] = useState((initial?.envNames ?? []).join(", "));
  const [mutability, setMutability] = useState<McpToolMutability>(
    initial?.mutability ?? "reversible_write",
  );
  const [targetObjectTypes, setTargetObjectTypes] = useState<McpTargetObjectType[]>(() => [
    ...(initial?.targetObjectTypes ?? []),
  ]);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);

  const effectiveTransport: "http" | "stdio" = allowStdio ? transport : "http";

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const slugCheck = validateGatewaySlug(slug);
    if (!slugCheck.ok) {
      setFailure({ title: "表单内容未通过校验", detail: slugCheck.message });
      return;
    }
    const cleanTitle = title.trim();
    if (cleanTitle === "" || [...cleanTitle].length > 80) {
      setFailure({ title: "表单内容未通过校验", detail: "标题长度须在 1 到 80 个字符之间。" });
      return;
    }
    if (effectiveTransport === "http" && url.trim() === "") {
      setFailure({ title: "表单内容未通过校验", detail: "请填写远端 HTTP MCP 端点 URL。" });
      return;
    }
    if (effectiveTransport === "stdio" && command.trim() === "") {
      setFailure({ title: "表单内容未通过校验", detail: "请填写受控 stdio 启动命令。" });
      return;
    }

    const secretField: { secretValue?: string | null } = clearSecret
      ? { secretValue: null }
      : secretDraft !== ""
        ? { secretValue: secretDraft }
        : {};

    const payload: ServerDraftPayload =
      effectiveTransport === "http"
        ? {
            slug: slugCheck.slug,
            title: cleanTitle,
            description: description.trim(),
            transport: "http",
            url: url.trim(),
            authHeaderName: authHeaderName.trim(),
            ...secretField,
            mutability,
            targetObjectTypes,
            enabled,
          }
        : {
            slug: slugCheck.slug,
            title: cleanTitle,
            description: description.trim(),
            transport: "stdio",
            command: command.trim(),
            args: splitLinesList(argsText),
            envNames: splitEnvNamesList(envNamesText),
            mutability,
            targetObjectTypes,
            enabled,
          };

    setSaving(true);
    setFailure(null);
    const err = await onSave(payload);
    setSaving(false);
    if (err !== null) {
      setFailure(err);
      return;
    }
    onClose();
  };

  return (
    <Dialog
      title={dialogTitle}
      description={dialogDescription}
      onClose={onClose}
      className="max-w-xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 pb-6">
        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <TextInput
            data-autofocus
            label="短名（slug）"
            placeholder="例如：shared-tools"
            hint="聚合工具命名空间前缀（禁含 __）"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            disabled={saving}
          />
          <TextInput
            label="标题"
            placeholder="例如：研发工具源"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={saving}
          />
        </div>

        <TextInput
          label="简介（可选）"
          placeholder="说明该 MCP 服务暴露的工具职责"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          disabled={saving}
        />

        <ServerTransportSelector
          allowStdio={allowStdio}
          transport={effectiveTransport}
          saving={saving}
          onSelect={setTransport}
        />

        {effectiveTransport === "http" ? (
          <ServerHttpFields
            isEditing={isEditing}
            hasSecret={initial?.hasSecret ?? false}
            secretMask={initial?.secretMask ?? ""}
            url={url}
            onUrlChange={setUrl}
            authHeaderName={authHeaderName}
            onAuthHeaderNameChange={setAuthHeaderName}
            secretDraft={secretDraft}
            onSecretDraftChange={setSecretDraft}
            clearSecret={clearSecret}
            onClearSecretChange={setClearSecret}
            saving={saving}
          />
        ) : (
          <ServerStdioFields
            command={command}
            onCommandChange={setCommand}
            argsText={argsText}
            onArgsTextChange={setArgsText}
            envNamesText={envNamesText}
            onEnvNamesTextChange={setEnvNamesText}
            saving={saving}
          />
        )}

        <MutabilityAndTargetFields
          mutability={mutability}
          onMutabilityChange={setMutability}
          targetObjectTypes={targetObjectTypes}
          onTargetObjectTypesChange={setTargetObjectTypes}
          disabled={saving}
        />

        <Switch
          label="启用此 MCP 服务"
          checked={enabled}
          onCheckedChange={setEnabled}
          disabled={saving}
        />

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "保存中…" : "保存 MCP 服务"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
