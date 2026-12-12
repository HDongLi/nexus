import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { gatewayCaseKey, TOKEN_ISSUED, TOKEN_REVOKED } from "./events.ts";
import { assertProjectGatewayAdmin } from "./project-capabilities.ts";
import type { McpGatewayTokenRow } from "./schema.ts";
import {
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  type CreateMcpGatewayTokenInput,
  type McpGatewayTokenShape,
} from "./schemas.ts";
import type { Caller, McpGatewayContext } from "./shared.ts";
import {
  constantTimeHashEquals,
  extractGatewayBearerToken,
  hashMcpGatewayToken,
  issueMcpGatewayToken,
  secondsUntilNextUtcMinute,
  utcMinuteOf,
} from "./tokens.ts";

/**
 * 工程作用域 BYOA `nxgw_` 网关令牌签发、吊销、恒时认证与原子分钟限频（2026-12-11 T-0127，设计 §5.1）。
 */

export interface AuthenticatedGatewayToken {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly tokenPrefix: string;
}

export type RpcTokenAuthOutcome =
  | { readonly kind: "ok"; readonly token: AuthenticatedGatewayToken }
  | { readonly kind: "invalid" }
  | { readonly kind: "expired" };

export function toMcpGatewayToken(row: McpGatewayTokenRow, now: Date): McpGatewayTokenShape {
  const expired = row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime();
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    rateLimitPerMinute: row.rateLimitPerMinute,
    expiresAt: row.expiresAt === null ? null : row.expiresAt.toISOString(),
    expired,
    lastUsedAt: row.lastUsedAt === null ? null : row.lastUsedAt.toISOString(),
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listMcpGatewayTokens(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
): Promise<McpGatewayTokenShape[]> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  const now = ctx.now();
  const rows = await ctx.deps.repo.tokens.listByProject(ctx.deps.db, projectId);
  return rows.map((row) => toMcpGatewayToken(row, now));
}

export async function createMcpGatewayToken(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  input: CreateMcpGatewayTokenInput,
  traceId?: string,
): Promise<{ token: McpGatewayTokenShape; secret: string }> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  const now = ctx.now();
  const name = input.name.trim();
  const rateLimitPerMinute = input.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE;

  let expiresAt: Date | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    const parsed = new Date(input.expiresAt);
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= now.getTime()) {
      throw new McpGatewayError(
        400,
        mcpGatewayErrorCodes.invalidRequest,
        "令牌到期时间必须严格晚于当前时间",
      );
    }
    expiresAt = parsed;
  }

  const issued = issueMcpGatewayToken();
  const created = await ctx.deps.db.transaction(async (tx) => {
    const dup = await ctx.deps.repo.tokens.findByProjectAndNameLower(
      tx,
      projectId,
      name.toLowerCase(),
    );
    if (dup !== undefined) {
      throw new McpGatewayError(
        409,
        mcpGatewayErrorCodes.tokenNameTaken,
        `该工程下已存在同名网关令牌「${name}」`,
      );
    }
    let row: McpGatewayTokenRow;
    try {
      row = await ctx.deps.repo.tokens.insert(tx, {
        id: randomUUID(),
        projectId,
        name,
        tokenHash: issued.tokenHash,
        tokenPrefix: issued.tokenPrefix,
        rateLimitPerMinute,
        expiresAt,
        minuteWindow: "",
        minuteCount: 0,
        lastUsedAt: null,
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
          mcpGatewayErrorCodes.tokenNameTaken,
          `该工程下已存在同名网关令牌「${name}」`,
        );
      }
      throw err;
    }
    await ctx.emit(
      tx,
      TOKEN_ISSUED,
      {
        tokenId: row.id,
        projectId,
        name: row.name,
        tokenPrefix: row.tokenPrefix,
        rateLimitPerMinute: row.rateLimitPerMinute,
        expiresAt: row.expiresAt === null ? null : row.expiresAt.toISOString(),
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `签发工程 MCP 网关令牌：${row.name}（${row.tokenPrefix}）`,
        summary: `限频 ${String(row.rateLimitPerMinute)} 次/分钟`,
        severity: "info",
      },
      { subject: row.id, traceId },
    );
    return row;
  });
  ctx.notifyEvents();
  return { token: toMcpGatewayToken(created, now), secret: issued.token };
}

export async function revokeMcpGatewayToken(
  ctx: McpGatewayContext,
  caller: Caller,
  projectId: string,
  tokenId: string,
  traceId?: string,
): Promise<{ ok: true }> {
  await assertProjectGatewayAdmin(ctx, caller, projectId);
  await ctx.deps.db.transaction(async (tx) => {
    const current = await ctx.deps.repo.tokens.findByIdForUpdate(tx, tokenId);
    if (current === undefined || current.projectId !== projectId) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程网关令牌");
    }
    const deleted = await ctx.deps.repo.tokens.delete(tx, tokenId);
    if (!deleted) {
      throw new McpGatewayError(404, mcpGatewayErrorCodes.notFound, "找不到指定的工程网关令牌");
    }
    await ctx.emit(
      tx,
      TOKEN_REVOKED,
      {
        tokenId: current.id,
        projectId,
        name: current.name,
        tokenPrefix: current.tokenPrefix,
        actorId: caller.id,
        caseKey: gatewayCaseKey(projectId),
        title: `吊销工程 MCP 网关令牌：${current.name}（${current.tokenPrefix}）`,
        summary: "令牌已立即失效",
        severity: "info",
      },
      { subject: current.id, traceId },
    );
  });
  ctx.notifyEvents();
  return { ok: true };
}

/** 传输层零读体前置恒时核验 Bearer nxgw_ 令牌与有效期（设计 §5.1 第 1..2 步）。 */
export async function authenticateRpcToken(
  ctx: McpGatewayContext,
  authorization: string | undefined,
): Promise<RpcTokenAuthOutcome> {
  const token = extractGatewayBearerToken(authorization);
  if (token === undefined) return { kind: "invalid" };
  const digest = hashMcpGatewayToken(token);
  const row = await ctx.deps.repo.tokens.findByTokenHash(ctx.deps.db, digest);
  if (row === undefined) return { kind: "invalid" };
  if (!constantTimeHashEquals(digest, row.tokenHash)) return { kind: "invalid" };
  const now = ctx.now();
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) {
    return { kind: "expired" };
  }
  return {
    kind: "ok",
    token: {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      tokenPrefix: row.tokenPrefix,
    },
  };
}

/** 短事务 FOR UPDATE 原子检查并递增当前 UTC 分钟调用计数（设计 §5.1 第 5 步）。 */
export async function consumeRpcTokenRateLimit(
  ctx: McpGatewayContext,
  tokenId: string,
): Promise<void> {
  await ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.deps.repo.tokens.findByIdForUpdate(tx, tokenId);
    if (row === undefined) {
      throw new McpGatewayError(
        401,
        mcpGatewayErrorCodes.tokenInvalid,
        "工程网关令牌缺失、无效或已吊销",
      );
    }
    const now = ctx.now();
    if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) {
      throw new McpGatewayError(401, mcpGatewayErrorCodes.tokenExpired, "工程网关令牌已过期");
    }
    const windowKey = utcMinuteOf(now);
    const used = row.minuteWindow === windowKey ? row.minuteCount : 0;
    if (used >= row.rateLimitPerMinute) {
      throw new McpGatewayError(
        429,
        mcpGatewayErrorCodes.rateLimited,
        `网关令牌调用超出限频上限（每分钟最多 ${String(row.rateLimitPerMinute)} 次）`,
        { rateLimitPerMinute: row.rateLimitPerMinute },
        secondsUntilNextUtcMinute(now),
      );
    }
    await ctx.deps.repo.tokens.recordUsage(tx, row.id, {
      minuteWindow: windowKey,
      minuteCount: used + 1,
      lastUsedAt: now,
    });
  });
}
