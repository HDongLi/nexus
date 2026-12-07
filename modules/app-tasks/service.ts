import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { AppTasksError, appTasksErrorCodes } from "./codes.ts";
import { TOKEN_CREATED, TOKEN_REVOKED, TOKEN_ROTATED, TOKEN_UPDATED } from "./events.ts";
import { tokenChangesOf, usedTodayOf } from "./limits.ts";
import type { AppTaskTokenRow } from "./schema.ts";
import {
  DEFAULT_DAILY_LIMIT,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  type AppTaskTokenShape,
  type CreateAppTaskTokenInput,
  type SubmitAppTaskInput,
  type UpdateAppTaskTokenPatch,
} from "./schemas.ts";
import type { AppTasksContext, AppTasksTuning } from "./shared.ts";
import {
  submitAppTask,
  toReceipt,
  type AuthenticatedAppTaskToken,
  type SubmitAppTaskResult,
} from "./submit.ts";
import {
  constantTimeHashEquals,
  extractBearerToken,
  hashAppTaskToken,
  issueAppTaskToken,
} from "./tokens.ts";

/**
 * 托管应用任务投递用例门面（AT-05..AT-14、AT-17，设计 P4，2026-12-07；铁律 8：≤ 300 行）。
 * 投递与限频主路径拆至 submit.ts，本文件聚焦令牌生命周期管理与统一门面分派。
 */

export { toReceipt };
export type { AuthenticatedAppTaskToken, SubmitAppTaskResult };

export interface AppTasksService {
  readonly tuning: Readonly<AppTasksTuning>;
  listTokens(projectId?: string): Promise<AppTaskTokenShape[]>;
  createToken(
    actorId: string,
    input: CreateAppTaskTokenInput,
    traceId: string | undefined,
  ): Promise<{ token: AppTaskTokenShape; secret: string }>;
  updateToken(
    actorId: string,
    tokenId: string,
    patch: UpdateAppTaskTokenPatch,
    traceId: string | undefined,
  ): Promise<AppTaskTokenShape>;
  rotateToken(
    actorId: string,
    tokenId: string,
    traceId: string | undefined,
  ): Promise<{ token: AppTaskTokenShape; secret: string }>;
  revokeToken(actorId: string, tokenId: string, traceId: string | undefined): Promise<{ ok: true }>;
  authenticateToken(
    authorization: string | undefined,
  ): Promise<AuthenticatedAppTaskToken | undefined>;
  submitTask(
    auth: AuthenticatedAppTaskToken,
    input: SubmitAppTaskInput,
    traceId: string | undefined,
  ): Promise<SubmitAppTaskResult>;
}

const NOT_FOUND_TOKEN = "找不到指定的应用投递令牌";

export function toAppTaskToken(row: AppTaskTokenRow, now: Date): AppTaskTokenShape {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    rateLimitPerMinute: row.rateLimitPerMinute,
    dailyLimit: row.dailyLimit,
    usedToday: usedTodayOf(row, now),
    lastUsedAt: row.lastUsedAt === null ? null : row.lastUsedAt.toISOString(),
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function nameTakenError(name: string): AppTasksError {
  return new AppTasksError(
    409,
    appTasksErrorCodes.tokenNameTaken,
    `该工程下已存在同名令牌「${name}」`,
  );
}

export function createAppTasksService(ctx: AppTasksContext): AppTasksService {
  const { db, repo } = ctx.deps;

  return {
    tuning: ctx.deps.tuning,

    async listTokens(projectId) {
      const now = ctx.now();
      const rows = await repo.list(db, projectId);
      return rows.map((row) => toAppTaskToken(row, now));
    },

    async createToken(actorId, input, traceId) {
      if (!(await ctx.deps.projectExists(input.projectId))) {
        throw new AppTasksError(404, "not_found", "找不到指定的工程");
      }
      const name = input.name.trim();
      const rateLimitPerMinute =
        input.rateLimitPerMinute === undefined
          ? DEFAULT_RATE_LIMIT_PER_MINUTE
          : input.rateLimitPerMinute;
      const dailyLimit = input.dailyLimit === undefined ? DEFAULT_DAILY_LIMIT : input.dailyLimit;
      const issued = issueAppTaskToken();
      const now = ctx.now();

      const created = await db.transaction(async (tx) => {
        const dup = await repo.findByProjectAndNameLower(tx, input.projectId, name.toLowerCase());
        if (dup !== undefined) throw nameTakenError(name);

        let inserted: AppTaskTokenRow;
        try {
          inserted = await repo.insert(tx, {
            id: randomUUID(),
            projectId: input.projectId,
            name,
            tokenHash: issued.tokenHash,
            tokenPrefix: issued.tokenPrefix,
            rateLimitPerMinute,
            dailyLimit,
            minuteWindow: "",
            minuteCount: 0,
            dailyWindow: "",
            dailyCount: 0,
            lastUsedAt: null,
            createdById: actorId,
            createdAt: now,
            updatedAt: now,
          });
        } catch (err: unknown) {
          if (isForeignKeyViolation(err)) {
            throw new AppTasksError(404, "not_found", "找不到指定的工程");
          }
          if (isUniqueViolation(err)) throw nameTakenError(name);
          throw err;
        }
        await ctx.emit(
          tx,
          TOKEN_CREATED,
          {
            tokenId: inserted.id,
            projectId: inserted.projectId,
            name: inserted.name,
            tokenPrefix: inserted.tokenPrefix,
            rateLimitPerMinute: inserted.rateLimitPerMinute,
            dailyLimit: inserted.dailyLimit,
            actorId,
          },
          { subject: inserted.id, traceId },
        );
        return inserted;
      });

      return { token: toAppTaskToken(created, now), secret: issued.token };
    },

    async updateToken(actorId, tokenId, patch, traceId) {
      const updated = await db.transaction(async (tx) => {
        const current = await repo.findByIdForUpdate(tx, tokenId);
        if (current === undefined) throw new AppTasksError(404, "not_found", NOT_FOUND_TOKEN);
        const merged = {
          name: patch.name === undefined ? current.name : patch.name.trim(),
          rateLimitPerMinute:
            patch.rateLimitPerMinute === undefined
              ? current.rateLimitPerMinute
              : patch.rateLimitPerMinute,
          dailyLimit: patch.dailyLimit === undefined ? current.dailyLimit : patch.dailyLimit,
        };
        const changes = tokenChangesOf(current, merged);
        if (changes === undefined) return current;

        if (changes.name !== undefined) {
          const dup = await repo.findByProjectAndNameLower(
            tx,
            current.projectId,
            merged.name.toLowerCase(),
          );
          if (dup !== undefined && dup.id !== current.id) throw nameTakenError(merged.name);
        }
        let saved: AppTaskTokenRow | undefined;
        try {
          saved = await repo.update(
            tx,
            tokenId,
            {
              ...(changes.name === undefined ? {} : { name: merged.name }),
              ...(changes.rateLimitPerMinute === undefined
                ? {}
                : { rateLimitPerMinute: merged.rateLimitPerMinute }),
              ...(changes.dailyLimit === undefined ? {} : { dailyLimit: merged.dailyLimit }),
            },
            ctx.now(),
          );
        } catch (err: unknown) {
          if (isUniqueViolation(err)) throw nameTakenError(merged.name);
          throw err;
        }
        if (saved === undefined) throw new AppTasksError(404, "not_found", NOT_FOUND_TOKEN);
        await ctx.emit(
          tx,
          TOKEN_UPDATED,
          { tokenId, projectId: current.projectId, actorId, changes },
          { subject: tokenId, traceId },
        );
        return saved;
      });
      return toAppTaskToken(updated, ctx.now());
    },

    async rotateToken(actorId, tokenId, traceId) {
      const issued = issueAppTaskToken();
      const now = ctx.now();
      const updated = await db.transaction(async (tx) => {
        const current = await repo.findByIdForUpdate(tx, tokenId);
        if (current === undefined) throw new AppTasksError(404, "not_found", NOT_FOUND_TOKEN);
        const saved = await repo.rotate(tx, tokenId, issued.tokenHash, issued.tokenPrefix, now);
        if (saved === undefined) throw new AppTasksError(404, "not_found", NOT_FOUND_TOKEN);
        await ctx.emit(
          tx,
          TOKEN_ROTATED,
          { tokenId, projectId: current.projectId, tokenPrefix: issued.tokenPrefix, actorId },
          { subject: tokenId, traceId },
        );
        return saved;
      });
      return { token: toAppTaskToken(updated, now), secret: issued.token };
    },

    async revokeToken(actorId, tokenId, traceId) {
      await db.transaction(async (tx) => {
        const current = await repo.findByIdForUpdate(tx, tokenId);
        if (current === undefined) throw new AppTasksError(404, "not_found", NOT_FOUND_TOKEN);
        const deleted = await repo.delete(tx, tokenId);
        if (!deleted) throw new AppTasksError(404, "not_found", NOT_FOUND_TOKEN);
        await ctx.emit(
          tx,
          TOKEN_REVOKED,
          {
            tokenId,
            projectId: current.projectId,
            name: current.name,
            tokenPrefix: current.tokenPrefix,
            actorId,
          },
          { subject: tokenId, traceId },
        );
      });
      return { ok: true };
    },

    async authenticateToken(authorization) {
      const token = extractBearerToken(authorization);
      if (token === undefined) return undefined;
      const digest = hashAppTaskToken(token);
      const row = await repo.findByTokenHash(db, digest);
      if (row === undefined) return undefined;
      if (!constantTimeHashEquals(digest, row.tokenHash)) return undefined;
      return { id: row.id, projectId: row.projectId, name: row.name };
    },

    submitTask: (auth, input, traceId) => submitAppTask(ctx, auth, input, traceId),
  };
}
