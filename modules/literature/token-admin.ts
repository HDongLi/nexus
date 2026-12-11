import { randomUUID } from "node:crypto";
import { LiteratureError, isUniqueViolation, literatureErrorCodes } from "./codes.ts";
import {
  TOKEN_CREATED,
  TOKEN_REVOKED,
  TOKEN_ROTATED,
  TOKEN_UPDATED,
  type LiteratureTokenChanges,
} from "./events.ts";
import type { AuthenticatedLiteratureToken } from "./ingest.ts";
import type { LiteratureSourceTokenRow } from "./schema.ts";
import {
  toLiteratureTokenView,
  type CreateLiteratureTokenInput,
  type LiteratureTokenView,
  type UpdateLiteratureTokenPatch,
} from "./schemas.ts";
import type { LiteratureContext } from "./shared.ts";
import {
  constantTimeHashEquals,
  extractLiteratureBearerToken,
  hashLiteratureToken,
  issueLiteratureToken,
} from "./tokens.ts";

/**
 * 外部事件源 nx_lit_ Bearer 令牌恒时鉴权与 5 条 admin 管理面用例
 * （2026-12-10 T-0120，设计 3A §4.1 & §4.3）。
 */

export async function authenticateLiteratureBearerToken(
  ctx: LiteratureContext,
  authorization: string | undefined,
): Promise<AuthenticatedLiteratureToken | undefined> {
  const token = extractLiteratureBearerToken(authorization);
  if (token === undefined) return undefined;
  const candidateHash = hashLiteratureToken(token);
  const row = await ctx.deps.tokensRepo.findByTokenHash(ctx.deps.db, candidateHash);
  if (row === undefined) return undefined;
  if (!constantTimeHashEquals(row.tokenHash, candidateHash)) return undefined;
  return {
    id: row.id,
    source: row.source,
    name: row.name,
    defaultProjectId: row.defaultProjectId,
  };
}

function computeTokenChanges(
  before: LiteratureSourceTokenRow,
  patch: UpdateLiteratureTokenPatch,
): LiteratureTokenChanges | undefined {
  const changes: LiteratureTokenChanges = {};
  if (patch.name !== undefined && patch.name !== before.name) {
    changes.name = { from: before.name, to: patch.name };
  }
  if (patch.defaultProjectId !== undefined && patch.defaultProjectId !== before.defaultProjectId) {
    changes.defaultProjectId = {
      from: before.defaultProjectId,
      to: patch.defaultProjectId,
    };
  }
  if (
    patch.rateLimitPerMinute !== undefined &&
    patch.rateLimitPerMinute !== before.rateLimitPerMinute
  ) {
    changes.rateLimitPerMinute = {
      from: before.rateLimitPerMinute,
      to: patch.rateLimitPerMinute,
    };
  }
  if (patch.dailyLimit !== undefined && patch.dailyLimit !== before.dailyLimit) {
    changes.dailyLimit = { from: before.dailyLimit, to: patch.dailyLimit };
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

export async function listLiteratureTokens(
  ctx: LiteratureContext,
  source?: string,
): Promise<LiteratureTokenView[]> {
  const now = ctx.now();
  const rows = await ctx.deps.tokensRepo.list(ctx.deps.db, source);
  return rows.map((r) => toLiteratureTokenView(r, now));
}

export async function createLiteratureToken(
  ctx: LiteratureContext,
  actorId: string,
  input: CreateLiteratureTokenInput,
  traceId: string | undefined,
): Promise<{ token: LiteratureTokenView; secret: string }> {
  const { db, tokensRepo, projectExists } = ctx.deps;
  const defaultProjectId = input.defaultProjectId ?? null;
  if (defaultProjectId !== null && !(await projectExists(defaultProjectId))) {
    throw new LiteratureError(404, "not_found", "没有这个工程");
  }

  const existing = await tokensRepo.findBySourceAndNameLower(
    db,
    input.source,
    input.name.toLowerCase(),
  );
  if (existing !== undefined) {
    throw new LiteratureError(
      409,
      literatureErrorCodes.tokenNameTaken,
      "同一事件源下该令牌名称已被占用",
    );
  }

  const issued = issueLiteratureToken();
  const now = ctx.now();
  const id = randomUUID();

  try {
    const created = await db.transaction(async (tx) => {
      const row = await tokensRepo.insert(tx, {
        id,
        source: input.source,
        name: input.name,
        defaultProjectId,
        tokenHash: issued.tokenHash,
        tokenPrefix: issued.tokenPrefix,
        rateLimitPerMinute: input.rateLimitPerMinute ?? null,
        dailyLimit: input.dailyLimit ?? null,
        minuteWindow: "",
        minuteCount: 0,
        dailyWindow: "",
        dailyCount: 0,
        lastUsedAt: null,
        createdById: actorId,
        createdAt: now,
        updatedAt: now,
      });

      await ctx.emit(
        tx,
        TOKEN_CREATED,
        {
          tokenId: row.id,
          source: row.source,
          name: row.name,
          defaultProjectId: row.defaultProjectId,
          tokenPrefix: row.tokenPrefix,
          rateLimitPerMinute: row.rateLimitPerMinute,
          dailyLimit: row.dailyLimit,
          actorId,
        },
        { subject: row.id, traceId },
      );
      return row;
    });

    ctx.deps.eventLog.notify();
    return {
      token: toLiteratureTokenView(created, now),
      secret: issued.token,
    };
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      throw new LiteratureError(
        409,
        literatureErrorCodes.tokenNameTaken,
        "同一事件源下该令牌名称已被占用",
      );
    }
    throw err;
  }
}

export async function updateLiteratureToken(
  ctx: LiteratureContext,
  actorId: string,
  tokenId: string,
  patch: UpdateLiteratureTokenPatch,
  traceId: string | undefined,
): Promise<LiteratureTokenView> {
  const { db, tokensRepo, projectExists } = ctx.deps;
  const current = await tokensRepo.findById(db, tokenId);
  if (current === undefined) {
    throw new LiteratureError(404, "not_found", "没有这枚事件源令牌");
  }

  if (
    patch.defaultProjectId !== undefined &&
    patch.defaultProjectId !== null &&
    !(await projectExists(patch.defaultProjectId))
  ) {
    throw new LiteratureError(404, "not_found", "没有这个工程");
  }

  const changes = computeTokenChanges(current, patch);
  const now = ctx.now();
  if (changes === undefined) {
    return toLiteratureTokenView(current, now);
  }

  if (patch.name !== undefined) {
    const clash = await tokensRepo.findBySourceAndNameLower(
      db,
      current.source,
      patch.name.toLowerCase(),
    );
    if (clash !== undefined && clash.id !== tokenId) {
      throw new LiteratureError(
        409,
        literatureErrorCodes.tokenNameTaken,
        "同一事件源下该令牌名称已被占用",
      );
    }
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await tokensRepo.update(tx, tokenId, patch, now);
      if (row === undefined) return undefined;
      await ctx.emit(
        tx,
        TOKEN_UPDATED,
        {
          tokenId: row.id,
          source: row.source,
          actorId,
          changes,
        },
        { subject: row.id, traceId },
      );
      return row;
    });
    if (updated === undefined) {
      throw new LiteratureError(404, "not_found", "没有这枚事件源令牌");
    }
    ctx.deps.eventLog.notify();
    return toLiteratureTokenView(updated, now);
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      throw new LiteratureError(
        409,
        literatureErrorCodes.tokenNameTaken,
        "同一事件源下该令牌名称已被占用",
      );
    }
    throw err;
  }
}

export async function rotateLiteratureToken(
  ctx: LiteratureContext,
  actorId: string,
  tokenId: string,
  traceId: string | undefined,
): Promise<{ token: LiteratureTokenView; secret: string }> {
  const { db, tokensRepo } = ctx.deps;
  const issued = issueLiteratureToken();
  const now = ctx.now();

  const updated = await db.transaction(async (tx) => {
    const row = await tokensRepo.rotate(tx, tokenId, issued.tokenHash, issued.tokenPrefix, now);
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      TOKEN_ROTATED,
      {
        tokenId: row.id,
        source: row.source,
        tokenPrefix: row.tokenPrefix,
        actorId,
      },
      { subject: row.id, traceId },
    );
    return row;
  });

  if (updated === undefined) {
    throw new LiteratureError(404, "not_found", "没有这枚事件源令牌");
  }
  ctx.deps.eventLog.notify();
  return {
    token: toLiteratureTokenView(updated, now),
    secret: issued.token,
  };
}

export async function revokeLiteratureToken(
  ctx: LiteratureContext,
  actorId: string,
  tokenId: string,
  traceId: string | undefined,
): Promise<{ ok: true }> {
  const { db, tokensRepo } = ctx.deps;

  const deleted = await db.transaction(async (tx) => {
    const existing = await tokensRepo.findById(tx, tokenId);
    if (existing === undefined) return false;
    const ok = await tokensRepo.delete(tx, tokenId);
    if (!ok) return false;
    await ctx.emit(
      tx,
      TOKEN_REVOKED,
      {
        tokenId: existing.id,
        source: existing.source,
        name: existing.name,
        actorId,
      },
      { subject: existing.id, traceId },
    );
    return true;
  });

  if (!deleted) {
    throw new LiteratureError(404, "not_found", "没有这枚事件源令牌");
  }
  ctx.deps.eventLog.notify();
  return { ok: true };
}
