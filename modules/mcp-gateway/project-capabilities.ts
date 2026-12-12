import type { Executor } from "@nexus/db";
import { isForeignKeyViolation } from "@nexus/db";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { decryptUpstreamSecret, formatUpstreamAuthHeader } from "./crypto.ts";
import { gatewayCaseKey, PROJECT_BINDINGS_UPDATED } from "./events.ts";
import {
  mergeEffectiveServers,
  mergeEffectiveSkills,
  type EffectiveServerInternal,
  type EffectiveSkillItem,
} from "./rules.ts";
import type { ProjectServerRow, ProjectSkillRow } from "./schema.ts";
import type {
  EffectiveCapabilitiesShape,
  ProjectCapabilitiesShape,
  ProjectMcpServerShape,
  ProjectSkillShape,
  SetProjectBindingsInput,
} from "./schemas.ts";
import type {
  Caller,
  McpGatewayContext,
  OpenhandsGatewayCapabilities,
  OpenhandsGatewayMcpEntry,
} from "./shared.ts";

/**
 * 工程两级管理员门禁、全局能力绑定与确定性能力聚合（2026-12-11 T-0127，设计 §2.2 & §3.4；严守单文件 ≤ 400 行）。
 */

function mapProjectSkill(row: ProjectSkillRow): ProjectSkillShape {
  return {
    id: row.id,
    projectId: row.projectId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    contentMarkdown: row.contentMarkdown,
    mutability: row.mutability,
    targetObjectTypes: [...row.targetObjectTypes],
    enabled: row.enabled,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapProjectServer(row: ProjectServerRow): ProjectMcpServerShape {
  return {
    id: row.id,
    projectId: row.projectId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    transport: "http",
    url: row.url,
    authHeaderName: row.authHeaderName,
    hasSecret: row.secretCipher !== "",
    secretMask: row.secretMask,
    mutability: row.mutability,
    targetObjectTypes: [...row.targetObjectTypes],
    enabled: row.enabled,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPublicEffective(
  skills: readonly EffectiveSkillItem[],
  servers: readonly EffectiveServerInternal[],
): EffectiveCapabilitiesShape {
  return {
    skills: skills.map((s) => ({
      ...s,
      targetObjectTypes: [...s.targetObjectTypes],
    })),
    servers: servers.map((srv) => ({
      id: srv.id,
      slug: srv.slug,
      title: srv.title,
      description: srv.description,
      transport: srv.transport,
      url: srv.url,
      authHeaderName: srv.authHeaderName,
      hasSecret: srv.secretCipher !== "",
      secretMask: srv.secretMask,
      command: srv.command,
      args: [...srv.args],
      envNames: [...srv.envNames],
      mutability: srv.mutability,
      targetObjectTypes: [...srv.targetObjectTypes],
      sourceScope: srv.sourceScope,
      overridesGlobal: srv.overridesGlobal,
    })),
  };
}

/** 两级管理员守卫（MG-02）：不可编辑回 404 not_found；可见但非两级管理员回 403 mcp_gateway_forbidden。 */
export async function assertProjectGatewayAdmin(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
): Promise<void> {
  if (!(await ctx.deps.canEditProject(caller, projectId))) {
    throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "没有这个工程");
  }
  if (!caller.isAdmin && !(await ctx.deps.isProjectAdmin(projectId, caller.id))) {
    throw new McpGatewayError(
      403,
      mcpGatewayErrorCodes.forbidden,
      "只有系统管理员或本工程管理员能管理工程能力与网关令牌",
    );
  }
}

export async function loadEffectiveInternal(
  ctx: McpGatewayContext,
  ex: Executor,
  projectId: string,
): Promise<{ skills: EffectiveSkillItem[]; servers: EffectiveServerInternal[] }> {
  const [boundSkills, projectSkills, boundServers, projectServers] = await Promise.all([
    ctx.deps.repo.projects.listBoundGlobalSkills(ex, projectId),
    ctx.deps.repo.projects.listSkills(ex, projectId),
    ctx.deps.repo.projects.listBoundGlobalServers(ex, projectId),
    ctx.deps.repo.projects.listServers(ex, projectId),
  ]);
  const skills = mergeEffectiveSkills(boundSkills, projectSkills);
  const servers = mergeEffectiveServers(
    boundServers.map((s) => ({
      ...s,
      transport: s.transport === "stdio" ? ("stdio" as const) : ("http" as const),
      args: s.argsJson,
      envNames: s.envNamesJson,
    })),
    projectServers.map((s) => ({
      ...s,
      transport: "http" as const,
      command: "",
      args: [],
      envNames: [],
    })),
  );
  return { skills, servers };
}

export async function resolveEffectiveCapabilities(
  ctx: McpGatewayContext,
  projectId: string,
): Promise<EffectiveCapabilitiesShape> {
  const internal = await loadEffectiveInternal(ctx, ctx.deps.db, projectId);
  return toPublicEffective(internal.skills, internal.servers);
}

export async function resolveOpenhandsCapabilities(
  ctx: McpGatewayContext,
  projectId: string,
): Promise<OpenhandsGatewayCapabilities> {
  const internal = await loadEffectiveInternal(ctx, ctx.deps.db, projectId);
  const skills = internal.skills.map((s) => ({
    name: s.slug,
    source: "skill_md" as const,
    path: `.nexus/mcp-gateway/skills/${s.slug}/SKILL.md`,
    content: s.contentMarkdown,
  }));
  const mcpServers: OpenhandsGatewayMcpEntry[] = [];
  for (const srv of internal.servers) {
    if (srv.transport === "stdio") {
      const env: Record<string, string> = {};
      for (const name of srv.envNames) {
        if (name.startsWith("NEXUS_")) continue;
        const val = ctx.deps.platformEnv[name];
        if (val !== undefined) env[name] = val;
      }
      mcpServers.push({
        name: srv.slug,
        transport: "stdio",
        command: srv.command,
        args: [...srv.args],
        env,
      });
    } else {
      const headers: Record<string, string> = {};
      if (srv.secretCipher !== "") {
        const plain = decryptUpstreamSecret(srv.secretCipher, ctx.cipherKey);
        const formatted = formatUpstreamAuthHeader(srv.authHeaderName, plain);
        if (formatted !== undefined) {
          headers[formatted.headerName] = formatted.headerValue;
        }
      }
      mcpServers.push({
        name: srv.slug,
        transport: "http",
        url: srv.url,
        headers,
      });
    }
  }
  return { skills, mcpServers };
}

async function buildProjectCapabilitiesSnapshot(
  ctx: McpGatewayContext,
  ex: Executor,
  projectId: string,
): Promise<ProjectCapabilitiesShape> {
  const [boundGlobalSkillIds, boundGlobalServerIds, customSkills, customServers, internal] =
    await Promise.all([
      ctx.deps.repo.projects.listBoundGlobalSkillIds(ex, projectId),
      ctx.deps.repo.projects.listBoundGlobalServerIds(ex, projectId),
      ctx.deps.repo.projects.listSkills(ex, projectId),
      ctx.deps.repo.projects.listServers(ex, projectId),
      loadEffectiveInternal(ctx, ex, projectId),
    ]);
  return {
    boundGlobalSkillIds,
    boundGlobalServerIds,
    customSkills: customSkills.map(mapProjectSkill),
    customServers: customServers.map(mapProjectServer),
    effective: toPublicEffective(internal.skills, internal.servers),
  };
}

export async function getProjectCapabilities(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
): Promise<ProjectCapabilitiesShape> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  return buildProjectCapabilitiesSnapshot(ctx, ctx.deps.db, projectId);
}

export async function setProjectBindings(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  input: SetProjectBindingsInput,
  traceId?: string,
): Promise<ProjectCapabilitiesShape> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  const skillIds = [...new Set(input.globalSkillIds)].sort();
  const serverIds = [...new Set(input.globalServerIds)].sort();

  const result = await ctx.deps.db.transaction(async (tx) => {
    const [foundSkills, foundServers] = await Promise.all([
      ctx.deps.repo.catalog.countSkillsByIds(tx, skillIds),
      ctx.deps.repo.catalog.countServersByIds(tx, serverIds),
    ]);
    if (foundSkills !== skillIds.length || foundServers !== serverIds.length) {
      throw new McpGatewayError(
        400,
        mcpGatewayErrorCodes.invalidRequest,
        "勾选的全局 Skill 或 MCP 服务编号中存在不存在的条目",
      );
    }
    const [curSkills, curServers] = await Promise.all([
      ctx.deps.repo.projects.listBoundGlobalSkillIds(tx, projectId),
      ctx.deps.repo.projects.listBoundGlobalServerIds(tx, projectId),
    ]);
    const same =
      JSON.stringify(curSkills) === JSON.stringify(skillIds) &&
      JSON.stringify(curServers) === JSON.stringify(serverIds);
    if (!same) {
      try {
        await ctx.deps.repo.projects.replaceBindings(tx, {
          projectId,
          globalSkillIds: skillIds,
          globalServerIds: serverIds,
          actorId: caller.id,
          at: ctx.now(),
        });
      } catch (err: unknown) {
        if (isForeignKeyViolation(err)) {
          throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "没有这个工程");
        }
        throw err;
      }
      await ctx.emit(
        tx,
        PROJECT_BINDINGS_UPDATED,
        {
          projectId,
          globalSkillIds: skillIds,
          globalServerIds: serverIds,
          actorId: caller.id,
          caseKey: gatewayCaseKey(projectId),
          title: "更新工程全局能力挂载绑定",
          summary: `已勾选 ${String(skillIds.length)} 项全局 Skill、${String(serverIds.length)} 项全局 MCP 服务`,
          severity: "info",
        },
        { subject: projectId, traceId },
      );
    }
    return { snapshot: await buildProjectCapabilitiesSnapshot(ctx, tx, projectId), changed: !same };
  });
  if (result.changed) ctx.notifyEvents();
  return result.snapshot;
}
