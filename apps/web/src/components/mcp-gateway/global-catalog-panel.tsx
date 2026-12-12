import { Button, ConfirmButton, InlineCode, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Plus } from "lucide-react";
import { useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import type {
  CreateGlobalServerBody,
  CreateSkillBody,
  GlobalMcpServer,
  GlobalSkill,
  UpdateGlobalServerBody,
  UpdateSkillBody,
} from "../../lib/mcp-gateway.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { ServerEditorDialog, type ServerDraftPayload } from "./server-editor-dialog.tsx";
import { SkillEditorDialog } from "./skill-editor-dialog.tsx";

/**
 * 系统管理员专属「全局可信目录」页签面板（2026-12-11 T-0128，设计 §7.1.3–§7.2；严守单文件 ≤ 300 行）：
 * 管理全平台可信 Skill 模板与全局远端 HTTP / 本机 OpenHands 受控 stdio MCP 服务。
 */

export function GlobalCatalogPanel({
  skills,
  servers,
  catalogFailure,
  onCreateSkill,
  onUpdateSkill,
  onDeleteSkill,
  onCreateServer,
  onUpdateServer,
  onDeleteServer,
}: {
  skills: readonly GlobalSkill[];
  servers: readonly GlobalMcpServer[];
  catalogFailure: Explanation | null;
  onCreateSkill: (body: CreateSkillBody) => Promise<Explanation | null>;
  onUpdateSkill: (skillId: string, body: UpdateSkillBody) => Promise<Explanation | null>;
  onDeleteSkill: (skillId: string) => Promise<Explanation | null>;
  onCreateServer: (body: CreateGlobalServerBody) => Promise<Explanation | null>;
  onUpdateServer: (serverId: string, body: UpdateGlobalServerBody) => Promise<Explanation | null>;
  onDeleteServer: (serverId: string) => Promise<Explanation | null>;
}) {
  const [skillModal, setSkillModal] = useState<
    { mode: "create" } | { mode: "edit"; item: GlobalSkill } | null
  >(null);
  const [serverModal, setServerModal] = useState<
    { mode: "create" } | { mode: "edit"; item: GlobalMcpServer } | null
  >(null);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);

  const saveServer = async (payload: ServerDraftPayload): Promise<Explanation | null> => {
    if (serverModal?.mode === "edit") {
      const body: UpdateGlobalServerBody =
        payload.transport === "http"
          ? {
              slug: payload.slug,
              title: payload.title,
              description: payload.description,
              transport: "http",
              url: payload.url ?? "",
              authHeaderName: payload.authHeaderName ?? "",
              ...(payload.secretValue !== undefined ? { secretValue: payload.secretValue } : {}),
              enabled: payload.enabled,
            }
          : {
              slug: payload.slug,
              title: payload.title,
              description: payload.description,
              transport: "stdio",
              command: payload.command ?? "",
              args: payload.args ?? [],
              envNames: payload.envNames ?? [],
              enabled: payload.enabled,
            };
      return onUpdateServer(serverModal.item.id, body);
    }

    const createBody: CreateGlobalServerBody =
      payload.transport === "http"
        ? {
            slug: payload.slug,
            title: payload.title,
            description: payload.description,
            transport: "http",
            url: payload.url ?? "",
            authHeaderName: payload.authHeaderName ?? "",
            ...(typeof payload.secretValue === "string" && payload.secretValue !== ""
              ? { secretValue: payload.secretValue }
              : {}),
            enabled: payload.enabled,
          }
        : {
            slug: payload.slug,
            title: payload.title,
            description: payload.description,
            transport: "stdio",
            command: payload.command ?? "",
            args: payload.args ?? [],
            envNames: payload.envNames ?? [],
            enabled: payload.enabled,
          };
    return onCreateServer(createBody);
  };

  const failure = actionFailure ?? catalogFailure;

  return (
    <div className="space-y-4">
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      <Panel
        title="全局可信 Skill 模板"
        aria-label="全局可信 Skill 模板"
        actions={
          <Button size="sm" onClick={() => setSkillModal({ mode: "create" })}>
            <Plus />
            新建全局 Skill
          </Button>
        }
      >
        {skills.length === 0 ? (
          <p className="text-ink-2">
            尚未登记全局可信 Skill 模板。创建后各工程管理员可按工程勾选挂载。
          </p>
        ) : (
          <ul aria-label="全局可信 Skill 清单" className="space-y-3">
            {skills.map((skill) => (
              <li
                key={skill.id}
                className="flex flex-col gap-3 rounded-card border border-border p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{skill.title}</span>
                    <InlineCode>{skill.slug}</InlineCode>
                    <StatusBadge tone={skill.enabled ? "ok" : "neutral"}>
                      {skill.enabled ? "已启用" : "已停用"}
                    </StatusBadge>
                  </div>
                  {skill.description !== "" ? (
                    <p className="text-ink-2">{skill.description}</p>
                  ) : null}
                  <p className="text-caption text-ink-3">
                    更新于 {formatLocalTime(skill.updatedAt)}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setSkillModal({ mode: "edit", item: skill })}
                  >
                    编辑
                  </Button>
                  <ConfirmButton
                    variant="secondary"
                    size="sm"
                    confirmLabel="确认删除"
                    onConfirm={() => {
                      setActionFailure(null);
                      void onDeleteSkill(skill.id).then((err) => {
                        if (err !== null) setActionFailure(err);
                      });
                    }}
                  >
                    删除
                  </ConfirmButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="全局可信 MCP 服务"
        aria-label="全局可信 MCP 服务"
        actions={
          <Button size="sm" onClick={() => setServerModal({ mode: "create" })}>
            <Plus />
            新建全局 MCP
          </Button>
        }
      >
        {servers.length === 0 ? (
          <p className="text-ink-2">
            尚未登记全局可信 MCP 服务。支持远端 HTTP JSON-RPC（代持密钥对全平台零明文）与仅对本机
            OpenHands 注入的受控 stdio。
          </p>
        ) : (
          <ul aria-label="全局可信 MCP 清单" className="space-y-3">
            {servers.map((srv) => (
              <li
                key={srv.id}
                className="flex flex-col gap-3 rounded-card border border-border p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{srv.title}</span>
                    <InlineCode>{srv.slug}</InlineCode>
                    <StatusBadge tone="neutral">
                      {srv.transport === "stdio" ? "受控 stdio" : "远端 HTTP"}
                    </StatusBadge>
                    <StatusBadge tone={srv.enabled ? "ok" : "neutral"}>
                      {srv.enabled ? "已启用" : "已停用"}
                    </StatusBadge>
                    {srv.transport === "http" ? (
                      srv.hasSecret ? (
                        <StatusBadge tone="ok">代持密钥 {srv.secretMask}</StatusBadge>
                      ) : (
                        <StatusBadge tone="neutral">无代持密钥</StatusBadge>
                      )
                    ) : null}
                  </div>
                  <p className="break-all font-mono text-caption text-ink-2">
                    {srv.transport === "http"
                      ? srv.url
                      : `${srv.command} ${srv.args.join(" ")}`.trim()}
                  </p>
                  {srv.description !== "" ? <p className="text-ink-2">{srv.description}</p> : null}
                  <p className="text-caption text-ink-3">更新于 {formatLocalTime(srv.updatedAt)}</p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setServerModal({ mode: "edit", item: srv })}
                  >
                    编辑
                  </Button>
                  <ConfirmButton
                    variant="secondary"
                    size="sm"
                    confirmLabel="确认删除"
                    onConfirm={() => {
                      setActionFailure(null);
                      void onDeleteServer(srv.id).then((err) => {
                        if (err !== null) setActionFailure(err);
                      });
                    }}
                  >
                    删除
                  </ConfirmButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {skillModal !== null ? (
        <SkillEditorDialog
          dialogTitle={skillModal.mode === "edit" ? "编辑全局可信 Skill" : "新建全局可信 Skill"}
          dialogDescription="全平台共享的可信规约模板，提交前同样执行九类敏感凭据同步扫描。"
          initial={skillModal.mode === "edit" ? skillModal.item : undefined}
          onSave={(body) =>
            skillModal.mode === "edit"
              ? onUpdateSkill(skillModal.item.id, body)
              : onCreateSkill(body)
          }
          onClose={() => setSkillModal(null)}
        />
      ) : null}

      {serverModal !== null ? (
        <ServerEditorDialog
          dialogTitle={
            serverModal.mode === "edit" ? "编辑全局可信 MCP 服务" : "新建全局可信 MCP 服务"
          }
          dialogDescription="远端 HTTP 服务可被 OpenHands 与外部 BYOA 网关代理；受控 stdio 仅在本机常驻 OpenHands 会话启动时注入。"
          allowStdio={true}
          initial={serverModal.mode === "edit" ? serverModal.item : undefined}
          onSave={saveServer}
          onClose={() => setServerModal(null)}
        />
      ) : null}
    </div>
  );
}
