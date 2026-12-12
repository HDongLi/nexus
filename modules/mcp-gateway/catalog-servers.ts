import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { encryptUpstreamSecret, maskSecretValue } from "./crypto.ts";
import { CATALOG_SERVER_DELETED, CATALOG_SERVER_UPSERTED } from "./events.ts";
import {
  normalizeSlug,
  normalizeTargetObjectTypes,
  validateAuthHeaderName,
  validateStdioConfig,
} from "./rules.ts";
import type { GlobalServerRow } from "./schema.ts";
import type {
  CreateGlobalMcpServerInput,
  GlobalMcpServerShape,
  UpdateGlobalMcpServerInput,
} from "./schemas.ts";
import type { McpGatewayContext } from "./shared.ts";
import { validateUpstreamUrl } from "./ssrf.ts";

/**
 * 全局可信 MCP 服务（远端 http + 受控 stdio）管理用例（2026-12-11 T-0127，设计 §4 序号 5..7；严守单文件 ≤ 400 行）。
 */

export function toGlobalMcpServer(row: GlobalServerRow): GlobalMcpServerShape {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    transport: row.transport === "stdio" ? "stdio" : "http",
    url: row.url,
    authHeaderName: row.authHeaderName,
    hasSecret: row.secretCipher !== "",
    secretMask: row.secretMask,
    command: row.command,
    args: [...row.argsJson],
    envNames: [...row.envNamesJson],
    mutability: row.mutability,
    targetObjectTypes: [...row.targetObjectTypes],
    enabled: row.enabled,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function badRequest(message: string): McpGatewayError {
  return new McpGatewayError(400, mcpGatewayErrorCodes.invalidRequest, message);
}

function slugTaken(slug: string): McpGatewayError {
  return new McpGatewayError(
    409,
    mcpGatewayErrorCodes.slugTaken,
    `全局 MCP 服务短名「${slug}」已被占用`,
  );
}

function slugOrThrow(raw: string): string {
  const checked = normalizeSlug(raw);
  if (!checked.ok) throw badRequest(checked.reason);
  return checked.slug;
}

function checkUpstreamUrlOrThrow(ctx: McpGatewayContext, rawUrl: string): string {
  const urlCheck = validateUpstreamUrl(rawUrl, { allowLoopback: ctx.deps.tuning.allowLoopback });
  if (urlCheck.kind === "ssrf_blocked") {
    throw new McpGatewayError(400, mcpGatewayErrorCodes.ssrfBlocked, urlCheck.reason);
  }
  if (urlCheck.kind === "invalid") throw badRequest(urlCheck.reason);
  return urlCheck.url;
}

function buildGlobalServerFields(ctx: McpGatewayContext, input: CreateGlobalMcpServerInput) {
  const slug = slugOrThrow(input.slug);
  const title = input.title.trim();
  const description = (input.description ?? "").trim();
  const mutability = input.mutability ?? "reversible_write";
  const targetObjectTypes = normalizeTargetObjectTypes(input.targetObjectTypes);
  const enabled = input.enabled ?? true;

  if (input.transport === "http") {
    if (
      (input.command !== undefined && input.command.trim() !== "") ||
      (input.args !== undefined && input.args.length > 0) ||
      (input.envNames !== undefined && input.envNames.length > 0)
    ) {
      throw badRequest("http 传输类型的 MCP 服务不得携带 command、args 或 envNames");
    }
    const rawUrl = (input.url ?? "").trim();
    if (rawUrl === "") throw badRequest("http 类型的 MCP 服务必须提供 url");
    const url = checkUpstreamUrlOrThrow(ctx, rawUrl);
    const rawSecret = input.secretValue ?? "";
    const hasSecret = rawSecret !== "";
    const headerCheck = validateAuthHeaderName(input.authHeaderName, hasSecret);
    if (!headerCheck.ok) throw badRequest(headerCheck.reason);
    return {
      slug,
      title,
      description,
      transport: "http" as const,
      url,
      authHeaderName: headerCheck.headerName,
      secretCipher: hasSecret ? encryptUpstreamSecret(rawSecret, ctx.cipherKey) : "",
      secretMask: hasSecret ? maskSecretValue(rawSecret) : "",
      command: "",
      argsJson: [] as string[],
      envNamesJson: [] as string[],
      mutability,
      targetObjectTypes,
      enabled,
    };
  }

  if (
    (input.url !== undefined && input.url.trim() !== "") ||
    (input.secretValue !== undefined && input.secretValue !== "") ||
    (input.authHeaderName !== undefined && input.authHeaderName.trim() !== "")
  ) {
    throw badRequest("stdio 传输类型的 MCP 服务不得携带 url、authHeaderName 或 secretValue");
  }
  const stdioCheck = validateStdioConfig({
    command: input.command,
    args: input.args,
    envNames: input.envNames,
  });
  if (!stdioCheck.ok) throw badRequest(stdioCheck.reason);
  return {
    slug,
    title,
    description,
    transport: "stdio" as const,
    url: "",
    authHeaderName: "",
    secretCipher: "",
    secretMask: "",
    command: stdioCheck.command,
    argsJson: stdioCheck.args,
    envNamesJson: stdioCheck.envNames,
    mutability,
    targetObjectTypes,
    enabled,
  };
}

export async function createGlobalMcpServer(
  ctx: McpGatewayContext,
  actorId: string,
  input: CreateGlobalMcpServerInput,
  traceId?: string,
): Promise<GlobalMcpServerShape> {
  const fields = buildGlobalServerFields(ctx, input);
  const now = ctx.now();
  const created = await ctx.deps.db.transaction(async (tx) => {
    const dup = await ctx.deps.repo.catalog.findServerBySlugLower(tx, fields.slug);
    if (dup !== undefined) throw slugTaken(fields.slug);
    let row: GlobalServerRow;
    try {
      row = await ctx.deps.repo.catalog.insertServer(tx, {
        id: randomUUID(),
        ...fields,
        createdById: actorId,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err: unknown) {
      if (isUniqueViolation(err)) throw slugTaken(fields.slug);
      throw err;
    }
    await ctx.emit(
      tx,
      CATALOG_SERVER_UPSERTED,
      {
        serverId: row.id,
        slug: row.slug,
        transport: fields.transport,
        hasSecret: row.secretCipher !== "",
        mutability: row.mutability,
        targetObjectTypes: [...row.targetObjectTypes],
        enabled: row.enabled,
        actorId,
        title: `登记全局可信 MCP 服务：${row.slug}`,
        summary: `${fields.transport.toUpperCase()} · ${row.title}`,
        severity: "info",
      },
      { subject: row.id, traceId },
    );
    return row;
  });
  ctx.notifyEvents();
  return toGlobalMcpServer(created);
}

export async function updateGlobalMcpServer(
  ctx: McpGatewayContext,
  actorId: string,
  serverId: string,
  patch: UpdateGlobalMcpServerInput,
  traceId?: string,
): Promise<GlobalMcpServerShape> {
  const updated = await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.catalog.findServerById(tx, serverId);
    if (current === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的全局 MCP 服务");
    }
    const nextTransport: "http" | "stdio" =
      patch.transport ?? (current.transport === "stdio" ? "stdio" : "http");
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

    let url = current.url;
    let authHeaderName = current.authHeaderName;
    let secretCipher = current.secretCipher;
    let secretMask = current.secretMask;
    let command = current.command;
    let argsJson = [...current.argsJson];
    let envNamesJson = [...current.envNamesJson];

    if (nextTransport === "http") {
      command = "";
      argsJson = [];
      envNamesJson = [];
      const candidateUrl = patch.url !== undefined ? patch.url.trim() : url;
      if (candidateUrl === "") throw badRequest("http 类型的 MCP 服务必须提供 url");
      url = checkUpstreamUrlOrThrow(ctx, candidateUrl);
      if (patch.secretValue === null || patch.secretValue === "") {
        secretCipher = "";
        secretMask = "";
      } else if (patch.secretValue !== undefined) {
        secretCipher = encryptUpstreamSecret(patch.secretValue, ctx.cipherKey);
        secretMask = maskSecretValue(patch.secretValue);
      }
      const hasSecret = secretCipher !== "";
      const rawHeader =
        patch.authHeaderName !== undefined ? patch.authHeaderName : hasSecret ? authHeaderName : "";
      const headerCheck = validateAuthHeaderName(rawHeader, hasSecret);
      if (!headerCheck.ok) throw badRequest(headerCheck.reason);
      authHeaderName = headerCheck.headerName;
    } else {
      url = "";
      authHeaderName = "";
      secretCipher = "";
      secretMask = "";
      const stdioCheck = validateStdioConfig({
        command: patch.command ?? command,
        args: patch.args ?? argsJson,
        envNames: patch.envNames ?? envNamesJson,
      });
      if (!stdioCheck.ok) throw badRequest(stdioCheck.reason);
      command = stdioCheck.command;
      argsJson = stdioCheck.args;
      envNamesJson = stdioCheck.envNames;
    }

    const same =
      slug === current.slug &&
      title === current.title &&
      description === current.description &&
      nextTransport === current.transport &&
      url === current.url &&
      authHeaderName === current.authHeaderName &&
      secretCipher === current.secretCipher &&
      secretMask === current.secretMask &&
      command === current.command &&
      JSON.stringify(argsJson) === JSON.stringify(current.argsJson) &&
      JSON.stringify(envNamesJson) === JSON.stringify(current.envNamesJson) &&
      mutability === current.mutability &&
      JSON.stringify(targetObjectTypes) === JSON.stringify(current.targetObjectTypes) &&
      enabled === current.enabled;
    if (same) return { row: current, changed: false };

    if (slug !== current.slug) {
      const dup = await ctx.deps.repo.catalog.findServerBySlugLower(tx, slug);
      if (dup !== undefined && dup.id !== current.id) throw slugTaken(slug);
    }
    let saved: GlobalServerRow | undefined;
    try {
      saved = await ctx.deps.repo.catalog.updateServer(
        tx,
        serverId,
        {
          slug,
          title,
          description,
          transport: nextTransport,
          url,
          authHeaderName,
          secretCipher,
          secretMask,
          command,
          argsJson,
          envNamesJson,
          mutability,
          targetObjectTypes,
          enabled,
        },
        ctx.now(),
      );
    } catch (err: unknown) {
      if (isUniqueViolation(err)) throw slugTaken(slug);
      throw err;
    }
    if (saved === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的全局 MCP 服务");
    }
    await ctx.emit(
      tx,
      CATALOG_SERVER_UPSERTED,
      {
        serverId: saved.id,
        slug: saved.slug,
        transport: nextTransport,
        hasSecret: saved.secretCipher !== "",
        mutability: saved.mutability,
        targetObjectTypes: [...saved.targetObjectTypes],
        enabled: saved.enabled,
        actorId,
        title: `更新全局可信 MCP 服务：${saved.slug}`,
        summary: `${nextTransport.toUpperCase()} · ${saved.title}`,
        severity: "info",
      },
      { subject: saved.id, traceId },
    );
    return { row: saved, changed: true };
  });
  if (updated.changed) ctx.notifyEvents();
  return toGlobalMcpServer(updated.row);
}

export async function deleteGlobalMcpServer(
  ctx: McpGatewayContext,
  actorId: string,
  serverId: string,
  traceId?: string,
): Promise<{ ok: true }> {
  await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.catalog.findServerById(tx, serverId);
    if (current === undefined) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的全局 MCP 服务");
    }
    await ctx.deps.repo.catalog.deleteServer(tx, serverId);
    await ctx.emit(
      tx,
      CATALOG_SERVER_DELETED,
      {
        serverId: current.id,
        slug: current.slug,
        actorId,
        title: `删除全局可信 MCP 服务：${current.slug}`,
        summary: current.title,
        severity: "info",
      },
      { subject: current.id, traceId },
    );
  });
  ctx.notifyEvents();
  return { ok: true };
}
