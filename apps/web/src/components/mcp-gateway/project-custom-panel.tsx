import { Button, ConfirmButton, InlineCode, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Plus } from "lucide-react";
import { useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import type {
  CreateProjectServerBody,
  CreateSkillBody,
  ProjectMcpServer,
  ProjectSkill,
  UpdateProjectServerBody,
  UpdateSkillBody,
} from "../../lib/mcp-gateway.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { MutabilityMetaBadges } from "./mutability-fields.tsx";
import { ServerEditorDialog, type ServerDraftPayload } from "./server-editor-dialog.tsx";
import { SkillEditorDialog } from "./skill-editor-dialog.tsx";

/**
 * 区块二 · 工程专属自定义 Skill（SKILL.md）与远端 HTTP MCP 服务面板（2026-12-11 T-0128，设计 §7.1.2–§7.2；严守单文件 ≤ 300 行）。
 */

export function ProjectCustomPanel({
  projectId,
  customSkills,
  customServers,
  onCreateSkill,
  onUpdateSkill,
  onDeleteSkill,
  onCreateServer,
  onUpdateServer,
  onDeleteServer,
}: {
  projectId: string;
  customSkills: readonly ProjectSkill[];
  customServers: readonly ProjectMcpServer[];
  onCreateSkill: (projectId: string, body: CreateSkillBody) => Promise<Explanation | null>;
  onUpdateSkill: (
    projectId: string,
    skillId: string,
    body: UpdateSkillBody,
  ) => Promise<Explanation | null>;
  onDeleteSkill: (projectId: string, skillId: string) => Promise<Explanation | null>;
  onCreateServer: (projectId: string, body: CreateProjectServerBody) => Promise<Explanation | null>;
  onUpdateServer: (
    projectId: string,
    serverId: string,
    body: UpdateProjectServerBody,
  ) => Promise<Explanation | null>;
  onDeleteServer: (projectId: string, serverId: string) => Promise<Explanation | null>;
}) {
  const [skillModal, setSkillModal] = useState<
    { mode: "create" } | { mode: "edit"; item: ProjectSkill } | null
  >(null);
  const [serverModal, setServerModal] = useState<
    { mode: "create" } | { mode: "edit"; item: ProjectMcpServer } | null
  >(null);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);

  const saveServer = async (payload: ServerDraftPayload): Promise<Explanation | null> => {
    const common = {
      slug: payload.slug,
      title: payload.title,
      description: payload.description,
      transport: "http" as const,
      url: payload.url ?? "",
      authHeaderName: payload.authHeaderName ?? "",
      mutability: payload.mutability,
      targetObjectTypes: payload.targetObjectTypes,
      enabled: payload.enabled,
    };
    if (serverModal?.mode === "edit") {
      return onUpdateServer(projectId, serverModal.item.id, {
        ...common,
        ...(payload.secretValue !== undefined ? { secretValue: payload.secretValue } : {}),
      });
    }
    return onCreateServer(projectId, {
      ...common,
      ...(typeof payload.secretValue === "string" && payload.secretValue !== ""
        ? { secretValue: payload.secretValue }
        : {}),
    });
  };

  return (
    <div className="space-y-4">
      {actionFailure !== null ? (
        <Notice tone="error" title={actionFailure.title} requestId={actionFailure.requestId}>
          {actionFailure.detail}
        </Notice>
      ) : null}

      <Panel
        title="工程专属 Skill（SKILL.md）"
        aria-label="工程专属 Skill"
        actions={
          <Button size="sm" onClick={() => setSkillModal({ mode: "create" })}>
            <Plus />
            新建工程 Skill
          </Button>
        }
      >
        {customSkills.length === 0 ? (
          <p className="text-ink-2">
            本工程尚未定义专属 SKILL.md 规约；同名短名会自动覆盖平台全局模板。
          </p>
        ) : (
          <ul aria-label="工程专属 Skill 清单" className="space-y-3">
            {customSkills.map((skill) => (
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
                    <MutabilityMetaBadges
                      mutability={skill.mutability}
                      targetObjectTypes={skill.targetObjectTypes}
                    />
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
                      void onDeleteSkill(projectId, skill.id).then((err) => {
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
        title="工程专属远端 MCP 服务"
        aria-label="工程专属远端 MCP 服务"
        actions={
          <Button size="sm" onClick={() => setServerModal({ mode: "create" })}>
            <Plus />
            新建远端 MCP
          </Button>
        }
      >
        {customServers.length === 0 ? (
          <p className="text-ink-2">
            本工程尚未登记专属远端 HTTP MCP 服务；认证密钥由平台加密代持，外部客户端零明文暴露。
          </p>
        ) : (
          <ul aria-label="工程专属 MCP 清单" className="space-y-3">
            {customServers.map((srv) => (
              <li
                key={srv.id}
                className="flex flex-col gap-3 rounded-card border border-border p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{srv.title}</span>
                    <InlineCode>{srv.slug}</InlineCode>
                    <StatusBadge tone="neutral">HTTP</StatusBadge>
                    <StatusBadge tone={srv.enabled ? "ok" : "neutral"}>
                      {srv.enabled ? "已启用" : "已停用"}
                    </StatusBadge>
                    {srv.hasSecret ? (
                      <StatusBadge tone="ok">代持密钥 {srv.secretMask}</StatusBadge>
                    ) : (
                      <StatusBadge tone="neutral">无代持密钥</StatusBadge>
                    )}
                    <MutabilityMetaBadges
                      mutability={srv.mutability}
                      targetObjectTypes={srv.targetObjectTypes}
                    />
                  </div>
                  <p className="break-all font-mono text-caption text-ink-2">{srv.url}</p>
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
                      void onDeleteServer(projectId, srv.id).then((err) => {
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
          dialogTitle={skillModal.mode === "edit" ? "编辑工程专属 Skill" : "新建工程专属 Skill"}
          dialogDescription="提交前将经过九类敏感凭据同步扫描，严禁在 SKILL.md 中写入私钥或令牌。"
          initial={skillModal.mode === "edit" ? skillModal.item : undefined}
          onSave={(body) =>
            skillModal.mode === "edit"
              ? onUpdateSkill(projectId, skillModal.item.id, body)
              : onCreateSkill(projectId, body)
          }
          onClose={() => setSkillModal(null)}
        />
      ) : null}

      {serverModal !== null ? (
        <ServerEditorDialog
          dialogTitle={
            serverModal.mode === "edit" ? "编辑工程远端 MCP 服务" : "新建工程远端 MCP 服务"
          }
          dialogDescription="工程级仅支持远端 HTTP JSON-RPC 端点（经双阶段 SSRF 防护与 AES-256-GCM 密钥代持）。"
          allowStdio={false}
          initial={
            serverModal.mode === "edit"
              ? {
                  ...serverModal.item,
                  command: "",
                  args: [],
                  envNames: [],
                }
              : undefined
          }
          onSave={saveServer}
          onClose={() => setServerModal(null)}
        />
      ) : null}
    </div>
  );
}
