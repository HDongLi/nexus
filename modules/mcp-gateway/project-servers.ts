import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { encryptUpstreamSecret, maskSecretValue } from "./crypto.ts";
import { gatewayCaseKey, PROJECT_SERVER_DELETED, PROJECT_SERVER_UPSERTED } from "./events.ts";
import { assertProjectGatewayAdmin } from "./project-capabilities.ts";
import { normalizeSlug, normalizeTargetObjectTypes, validateAuthHeaderName } from "./rules.ts";
import type { ProjectServerRow } from "./schema.ts";
import type {
  CreateProjectMcpServerInput,
  ProjectMcpServerShape,
  UpdateProjectMcpServerInput,
} from "./schemas.ts";
import type { Caller, McpGatewayContext } from "./shared.ts";
import { validateUpstreamUrl } from "./ssrf.ts";

/**
 * 工程专属远端 HTTP MCP 服务管理用例（2026-12-11 T-0127，设计 §4 序号 13..15；严守单文件 ≤ 400 行）。
 */

export function toProjectMcpServer(row: ProjectServerRow): ProjectMcpServerShape {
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

function slugOrThrow(raw: string): string {
  const checked = normalizeSlug(raw);
  if (!checked.ok) {
    throw new McpGatewayError(400, mcpGatewayErrorCodes.invalidRequest, checked.reason);
  }
  return checked.slug;
}

function checkUpstreamUrlOrThrow(ctx: McpGatewayContext, rawUrl: string): string {
  const urlCheck = validateUpstreamUrl(rawUrl, { allowLoopback: ctx.deps.tuning.allowLoopback });
  if (urlCheck.kind === "ssrf_blocked") {
    throw new McpGatewayError(400, mcpGatewayErrorCodes.ssrfBlocked, urlCheck.reason);
  }
  if (urlCheck.kind === "invalid") {
    throw new McpGatewayError(400, mcpGatewayErrorCodes.invalidRequest, urlCheck.reason);
  }
  return urlCheck.url;
}

export async function createProjectMcpServer(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  input: CreateProjectMcpServerInput,
  traceId?: string,
): Promise<ProjectMcpServerShape> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  if (input.transport !== undefined && input.transport !== "http") {
    throw new McpGatewayError(
      400,
      mcpGatewayErrorCodes.invalidRequest,
      "工程级仅允许注册远端 http MCP 服务",
    );
  }
  const slug = slugOrThrow(input.slug);
  const title = input.title.trim();
  const description = (input.description ?? "").trim();
  const url = checkUpstreamUrlOrThrow(ctx, input.url);
  const rawSecret = input.secretValue ?? "";
  const hasSecret = rawSecret !== "";
  const headerCheck = validateAuthHeaderName(input.authHeaderName, hasSecret);
  if (!headerCheck.ok) {
    throw new McpGatewayError(400, mcpGatewayErrorCodes.invalidRequest, headerCheck.reason);
  }
  const mutability = input.mutability ?? "reversible_write";
  const targetObjectTypes = normalizeTargetObjectTypes(input.targetObjectTypes);
  const enabled = input.enabled ?? true;
  const now = ctx.now();

  const created = await ctx.deps.db.transaction(async (tx) => {
    const dup = await ctx.deps.repo.projects.findServerBySlugLower(tx, projectId, slug);
    if (dup !== undefined) {
      throw new McpGatewayError(
        409,
        mcpGatewayErrorCodes.slugTaken,
        `该工程下已存在同名 MCP 服务「${slug}」`,
      );
    }
    let row: ProjectServerRow;
    try {
      row = await ctx.deps.repo.projects.insertServer(tx, {
        id: randomUUID(),
        projectId,
        slug,
        title,
        description,
        transport: "http",
        url,
        authHeaderName: headerCheck.headerName,
        secretCipher: hasSecret ? encryptUpstreamSecret(rawSecret, ctx.cipherKey) : "",
        secretMask: hasSecret ? maskSecretValue(rawSecret) : "",
        mutability,
        targetObjectTypes,
        enabled,
        createdById: caller.id,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err: unknown) {
      if (isForeignKeyViolation(err)) {
        throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "没有这个工程");
      }
      if (isUniqueViolation(err)) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `该工程下已存在同名 MCP 服务「${slug}」`,
        );
      }
      throw err;
    }
    await ctx.emit(
      tx,
      PROJECT_SERVER_UPSERTED,
      {
        projectId,
        serverId: row.id,
        slug: row.slug,
        transport: "http",
        hasSecret: row.secretCipher !== "",
        mutability: row.mutability,
        targetObjectTypes: [...row.targetObjectTypes],
        enabled: row.enabled,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `新建工程远端 MCP 服务：${row.slug}`,
        summary: row.title,
        severity: "info",
      },
      { subject: row.id, traceId },
    );
    return row;
  });
  ctx.notifyEvents();
  return toProjectMcpServer(created);
}

export async function updateProjectMcpServer(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  serverId: string,
  patch: UpdateProjectMcpServerInput,
  traceId?: string,
): Promise<ProjectMcpServerShape> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.projects.findServerById(tx, serverId);
    if (current === undefined || current.projectId !== projectId) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程 MCP 服务");
    }
    const slug = patch.slug === undefined ? current.slug : slugOrThrow(patch.slug);
    const title = patch.title === undefined ? current.title : patch.title.trim();
    const description =
      patch.description === undefined ? current.description : patch.description.trim();
    const mutability = patch.mutability ?? current.mutability;
    const targetObjectTypes =
      patch.targetObjectTypes === undefined
        ? [...current.targetObjectTypes]
        : normalizeTargetObjectTypes(patch.targetObjectTypes);
    const enabled = patch.enabled ?? current.enabled;
    const url = patch.url !== undefined ? checkUpstreamUrlOrThrow(ctx, patch.url) : current.url;

    let secretCipher = current.secretCipher;
    let secretMask = current.secretMask;
    if (patch.secretValue === null || patch.secretValue === "") {
      secretCipher = "";
      secretMask = "";
    } else if (patch.secretValue !== undefined) {
      secretCipher = encryptUpstreamSecret(patch.secretValue, ctx.cipherKey);
      secretMask = maskSecretValue(patch.secretValue);
    }
    const hasSecret = secretCipher !== "";
    const rawHeader =
      patch.authHeaderName !== undefined
        ? patch.authHeaderName
        : hasSecret
          ? current.authHeaderName
          : "";
    const headerCheck = validateAuthHeaderName(rawHeader, hasSecret);
    if (!headerCheck.ok) {
      throw new McpGatewayError(400, mcpGatewayErrorCodes.invalidRequest, headerCheck.reason);
    }
    const authHeaderName = headerCheck.headerName;

    const same =
      slug === current.slug &&
      title === current.title &&
      description === current.description &&
      url === current.url &&
      authHeaderName === current.authHeaderName &&
      secretCipher === current.secretCipher &&
      secretMask === current.secretMask &&
      mutability === current.mutability &&
      JSON.stringify(targetObjectTypes) === JSON.stringify(current.targetObjectTypes) &&
      enabled === current.enabled;
    if (same) return { row: current, changed: false };

    if (slug !== current.slug) {
      const dup = await ctx.deps.repo.projects.findServerBySlugLower(tx, projectId, slug);
      if (dup !== undefined && dup.id !== current.id) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `该工程下已存在同名 MCP 服务「${slug}」`,
        );
      }
    }
    let saved: ProjectServerRow | undefined;
    try {
      saved = await ctx.deps.repo.projects.updateServer(
        tx,
        serverId,
        {
          slug,
          title,
          description,
          url,
          authHeaderName,
          secretCipher,
          secretMask,
          mutability,
          targetObjectTypes,
          enabled,
        },
        ctx.now(),
      );
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        throw new McpGatewayError(
          409,
          mcpGatewayErrorCodes.slugTaken,
          `该工程下已存在同名 MCP 服务「${slug}」`,
        );
      }
      throw err;
    }
    if (saved === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程 MCP 服务");
    }
    await ctx.emit(
      tx,
      PROJECT_SERVER_UPSERTED,
      {
        projectId,
        serverId: saved.id,
        slug: saved.slug,
        transport: "http",
        hasSecret: saved.secretCipher !== "",
        mutability: saved.mutability,
        targetObjectTypes: [...saved.targetObjectTypes],
        enabled: saved.enabled,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `更新工程远端 MCP 服务：${saved.slug}`,
        summary: saved.title,
        severity: "info",
      },
      { subject: saved.id, traceId },
    );
    return { row: saved, changed: true };
  });
  if (updated.changed) ctx.notifyEvents();
  return toProjectMcpServer(updated.row);
}

export async function deleteProjectMcpServer(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  serverId: string,
  traceId?: string,
): Promise<{ ok: true }> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.projects.findServerById(tx, serverId);
    if (current === undefined || current.projectId !== projectId) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程 MCP 服务");
    }
    await ctx.deps.repo.projects.deleteServer(tx, serverId);
    await ctx.emit(
      tx,
      PROJECT_SERVER_DELETED,
      {
        projectId,
        serverId: current.id,
        slug: current.slug,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `删除工程远端 MCP 服务：${current.slug}`,
        summary: current.title,
        severity: "info",
      },
      { subject: current.id, traceId },
    );
  });
  ctx.notifyEvents();
  return { ok: true };
}
