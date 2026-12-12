import { InlineCode, Notice, Panel, StatusBadge, Switch } from "@nexus/ui-kit";
import { useMemo, useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  effectiveSourceBadgeOf,
  type GlobalMcpServer,
  type GlobalSkill,
  type ProjectCapabilities,
  type SetProjectBindingsBody,
} from "../../lib/mcp-gateway.ts";
import { MutabilityMetaBadges } from "./mutability-fields.tsx";

/**
 * 区块一 · 工程勾选全局可信能力挂载与最终生效能力预览（2026-12-11 T-0128，设计 §7.1.2–§7.2；严守单文件 ≤ 300 行）。
 */

export function ProjectBindingsPanel({
  projectId,
  catalogSkills,
  catalogServers,
  capabilities,
  onSaveBindings,
}: {
  projectId: string;
  catalogSkills: readonly GlobalSkill[];
  catalogServers: readonly GlobalMcpServer[];
  capabilities: ProjectCapabilities;
  onSaveBindings: (projectId: string, body: SetProjectBindingsBody) => Promise<Explanation | null>;
}) {
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);

  const boundSkillSet = useMemo(
    () => new Set(capabilities.boundGlobalSkillIds),
    [capabilities.boundGlobalSkillIds],
  );
  const boundServerSet = useMemo(
    () => new Set(capabilities.boundGlobalServerIds),
    [capabilities.boundGlobalServerIds],
  );

  const handleToggleSkill = async (skillId: string, next: boolean): Promise<void> => {
    const nextIds = next
      ? [...new Set([...capabilities.boundGlobalSkillIds, skillId])]
      : capabilities.boundGlobalSkillIds.filter((id) => id !== skillId);
    setSaving(true);
    setFailure(null);
    const err = await onSaveBindings(projectId, {
      globalSkillIds: nextIds,
      globalServerIds: [...capabilities.boundGlobalServerIds],
    });
    setSaving(false);
    if (err !== null) setFailure(err);
  };

  const handleToggleServer = async (serverId: string, next: boolean): Promise<void> => {
    const nextIds = next
      ? [...new Set([...capabilities.boundGlobalServerIds, serverId])]
      : capabilities.boundGlobalServerIds.filter((id) => id !== serverId);
    setSaving(true);
    setFailure(null);
    const err = await onSaveBindings(projectId, {
      globalSkillIds: [...capabilities.boundGlobalSkillIds],
      globalServerIds: nextIds,
    });
    setSaving(false);
    if (err !== null) setFailure(err);
  };

  const { effective } = capabilities;

  return (
    <Panel
      title="全局可信能力挂载与生效预览"
      aria-label="全局可信能力挂载与生效预览"
      bodyClassName="space-y-5 p-5"
    >
      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
        </Notice>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-2.5 rounded-card border border-border p-4">
          <h3 className="font-medium text-foreground">平台全局可信 Skill</h3>
          {catalogSkills.length === 0 ? (
            <p className="text-ink-2">平台暂未登记全局可信 Skill 模板。</p>
          ) : (
            <ul aria-label="可勾选全局 Skill 清单" className="space-y-3">
              {catalogSkills.map((skill) => (
                <li
                  key={skill.id}
                  className="rounded-control border border-border bg-fill px-3 py-2.5"
                >
                  <Switch
                    label={`${skill.title} (${skill.slug})`}
                    hint={
                      !skill.enabled
                        ? "全局已停用（勾选后待系统管理员启用生效）"
                        : skill.description || "全局可信规约模板"
                    }
                    checked={boundSkillSet.has(skill.id)}
                    disabled={saving}
                    onCheckedChange={(checked) => void handleToggleSkill(skill.id, checked)}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-2.5 rounded-card border border-border p-4">
          <h3 className="font-medium text-foreground">平台全局可信 MCP 服务</h3>
          {catalogServers.length === 0 ? (
            <p className="text-ink-2">平台暂未登记全局可信 MCP 服务。</p>
          ) : (
            <ul aria-label="可勾选全局 MCP 清单" className="space-y-3">
              {catalogServers.map((srv) => {
                const protoText =
                  srv.transport === "stdio" ? "本机受控 stdio" : "远端 HTTP JSON-RPC";
                const secretText = srv.hasSecret ? ` · 代持密钥 ${srv.secretMask}` : "";
                const statusNote = !srv.enabled ? " · 全局已停用" : "";
                return (
                  <li
                    key={srv.id}
                    className="rounded-control border border-border bg-fill px-3 py-2.5"
                  >
                    <Switch
                      label={`${srv.title} (${srv.slug})`}
                      hint={`${protoText}${secretText}${statusNote}${srv.description ? ` · ${srv.description}` : ""}`}
                      checked={boundServerSet.has(srv.id)}
                      disabled={saving}
                      onCheckedChange={(checked) => void handleToggleServer(srv.id, checked)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <div
        role="region"
        aria-label="最终生效能力预览"
        className="space-y-3 rounded-card border border-border bg-fill p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium text-foreground">本工程最终生效能力快照</h3>
          <span className="text-caption text-ink-3">
            生效 Skill {String(effective.skills.length)} 项 · 生效 MCP{" "}
            {String(effective.servers.length)} 项
          </span>
        </div>

        {effective.skills.length === 0 && effective.servers.length === 0 ? (
          <p className="text-ink-2">
            当前工程尚未启用任何 Skill 或 MCP
            服务。勾选上方全局能力或在下方新建工程专属能力后即时生效。
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="space-y-1.5">
              <p className="text-caption font-medium text-ink-3">生效 Skills（MCP Prompts）</p>
              {effective.skills.length === 0 ? (
                <p className="text-ink-2">暂无生效 Skill。</p>
              ) : (
                <ul className="space-y-1.5">
                  {effective.skills.map((item) => {
                    const badge = effectiveSourceBadgeOf(item);
                    return (
                      <li
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-card px-3 py-2"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{item.title}</span>
                          <InlineCode>{item.slug}</InlineCode>
                          <MutabilityMetaBadges mutability={item.mutability} />
                        </div>
                        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="text-caption font-medium text-ink-3">生效 MCP 服务</p>
              {effective.servers.length === 0 ? (
                <p className="text-ink-2">暂无生效 MCP 服务。</p>
              ) : (
                <ul className="space-y-1.5">
                  {effective.servers.map((srv) => {
                    const badge = effectiveSourceBadgeOf(srv);
                    return (
                      <li
                        key={srv.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-card px-3 py-2"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{srv.title}</span>
                          <InlineCode>{srv.slug}</InlineCode>
                          <StatusBadge tone="neutral">
                            {srv.transport === "stdio" ? "受控 stdio" : "HTTP"}
                          </StatusBadge>
                          <MutabilityMetaBadges mutability={srv.mutability} />
                        </div>
                        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </Panel>
  );
}
