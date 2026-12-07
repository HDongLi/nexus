import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { AiGatewayError, aiGatewayErrorCodes, fieldInvalid } from "./codes.ts";
import { APP_CREATED, APP_REVOKED, APP_TOKEN_ROTATED, APP_UPDATED } from "./events.ts";
import { appChangesOf, normalizeAppSlug, utcDayOf } from "./rules.ts";
import type { AppRow } from "./schema.ts";
import type { AiGatewayAppShape, CreateAppInput, UpdateAppPatch } from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";
import {
  constantTimeHashEquals,
  extractBearerToken,
  hashAppToken,
  issueAppToken,
} from "./tokens.ts";

/**
 * 应用令牌生命周期、日配额配置与恒时鉴权（GW-25..GW-29、GW-31，2026-12-06）。
 */

export interface AuthenticatedGatewayApp {
  id: string;
  appSlug: string;
  displayName: string;
  quotaDaily: number | null;
}

function toAppShape(
  row: AppRow,
  today: { calls: number; tokens: number } | undefined,
): AiGatewayAppShape {
  return {
    id: row.id,
    appSlug: row.appSlug,
    displayName: row.displayName,
    tokenPrefix: row.tokenPrefix,
    quotaDaily: row.quotaDaily,
    tokensUsedToday: today?.tokens ?? 0,
    callsToday: today?.calls ?? 0,
    lastUsedAt: row.lastUsedAt === null ? null : row.lastUsedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface AppsService {
  listApps(): Promise<AiGatewayAppShape[]>;
  createApp(
    actorId: string,
    input: CreateAppInput,
    traceId: string | undefined,
  ): Promise<{ app: AiGatewayAppShape; token: string }>;
  updateApp(
    actorId: string,
    appId: string,
    patch: UpdateAppPatch,
    traceId: string | undefined,
  ): Promise<AiGatewayAppShape>;
  rotateAppToken(
    actorId: string,
    appId: string,
    traceId: string | undefined,
  ): Promise<{ app: AiGatewayAppShape; token: string }>;
  revokeApp(actorId: string, appId: string, traceId: string | undefined): Promise<{ ok: true }>;
  authenticateApp(authorization: string | undefined): Promise<AuthenticatedGatewayApp | undefined>;
  whenIdle(): Promise<void>;
}

export function createAppsService(ctx: AiGatewayContext): AppsService {
  const { db, repo, usageRepo } = ctx.deps;
  const pendingTouches = new Set<Promise<void>>();

  function scheduleLastUsedTouch(app: AppRow): void {
    const now = ctx.now();
    if (
      app.lastUsedAt !== null &&
      now.getTime() - app.lastUsedAt.getTime() <= ctx.deps.tuning.lastUsedThrottleMs
    ) {
      return;
    }
    const flight = repo
      .touchAppLastUsed(db, app.id, now)
      .catch((err: unknown) => {
        ctx.deps.log.warn({ err, appId: app.id }, "刷新应用令牌 lastUsedAt 失败");
      })
      .finally(() => {
        pendingTouches.delete(flight);
      });
    pendingTouches.add(flight);
  }

  return {
    async listApps() {
      const [apps, todayMap] = await Promise.all([
        repo.listApps(db),
        usageRepo.todayStatsByApp(db, utcDayOf(ctx.now())),
      ]);
      return apps.map((row) => toAppShape(row, todayMap.get(row.appSlug)));
    },

    async createApp(actorId, input, traceId) {
      const appSlug = normalizeAppSlug(input.appSlug);
      if (appSlug === undefined) throw fieldInvalid("appSlug", "应用短名格式不合法");
      const displayName = (input.displayName ?? appSlug).trim();
      const quotaDaily = input.quotaDaily ?? null;
      const issued = issueAppToken();
      const now = ctx.now();

      const created = await db.transaction(async (tx) => {
        const dup = await repo.findAppBySlugLower(tx, appSlug);
        if (dup !== undefined) {
          throw new AiGatewayError(
            409,
            aiGatewayErrorCodes.appExists,
            `应用 "${appSlug}" 已有有效令牌，如需更换请使用轮换接口`,
          );
        }
        let inserted: AppRow;
        try {
          inserted = await repo.insertApp(tx, {
            id: randomUUID(),
            appSlug,
            displayName,
            tokenHash: issued.tokenHash,
            tokenPrefix: issued.tokenPrefix,
            quotaDaily,
            lastUsedAt: null,
            createdAt: now,
            updatedAt: now,
          });
        } catch (err: unknown) {
          if (isUniqueViolation(err)) {
            throw new AiGatewayError(
              409,
              aiGatewayErrorCodes.appExists,
              `应用 "${appSlug}" 已有有效令牌，如需更换请使用轮换接口`,
            );
          }
          throw err;
        }
        await ctx.emit(
          tx,
          APP_CREATED,
          {
            actorId,
            appSlug: inserted.appSlug,
            tokenPrefix: inserted.tokenPrefix,
            quotaDaily: inserted.quotaDaily,
          },
          { subject: inserted.id, traceId },
        );
        return inserted;
      });

      const todayMap = await usageRepo.todayStatsByApp(db, utcDayOf(ctx.now()));
      return {
        app: toAppShape(created, todayMap.get(created.appSlug)),
        token: issued.token,
      };
    },

    async updateApp(actorId, appId, patch, traceId) {
      const updated = await db.transaction(async (tx) => {
        const current = await repo.findAppByIdForUpdate(tx, appId);
        if (current === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的应用令牌记录");
        }
        const merged = {
          displayName:
            patch.displayName === undefined ? current.displayName : patch.displayName.trim(),
          quotaDaily: patch.quotaDaily === undefined ? current.quotaDaily : patch.quotaDaily,
        };
        const changes = appChangesOf(current, merged);
        if (changes === undefined) return current;

        const saved = await repo.updateApp(
          tx,
          appId,
          {
            ...(changes.displayName === undefined ? {} : { displayName: merged.displayName }),
            ...(changes.quotaDaily === undefined ? {} : { quotaDaily: merged.quotaDaily }),
          },
          ctx.now(),
        );
        if (saved === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的应用令牌记录");
        }
        await ctx.emit(
          tx,
          APP_UPDATED,
          { actorId, appSlug: current.appSlug, changes },
          { subject: appId, traceId },
        );
        return saved;
      });

      const todayMap = await usageRepo.todayStatsByApp(db, utcDayOf(ctx.now()));
      return toAppShape(updated, todayMap.get(updated.appSlug));
    },

    async rotateAppToken(actorId, appId, traceId) {
      const issued = issueAppToken();
      const updated = await db.transaction(async (tx) => {
        const current = await repo.findAppByIdForUpdate(tx, appId);
        if (current === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的应用令牌记录");
        }
        const saved = await repo.rotateAppToken(
          tx,
          appId,
          issued.tokenHash,
          issued.tokenPrefix,
          ctx.now(),
        );
        if (saved === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的应用令牌记录");
        }
        await ctx.emit(
          tx,
          APP_TOKEN_ROTATED,
          { actorId, appSlug: current.appSlug, tokenPrefix: issued.tokenPrefix },
          { subject: appId, traceId },
        );
        return saved;
      });

      const todayMap = await usageRepo.todayStatsByApp(db, utcDayOf(ctx.now()));
      return {
        app: toAppShape(updated, todayMap.get(updated.appSlug)),
        token: issued.token,
      };
    },

    async revokeApp(actorId, appId, traceId) {
      await db.transaction(async (tx) => {
        const current = await repo.findAppByIdForUpdate(tx, appId);
        if (current === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的应用令牌记录");
        }
        const deleted = await repo.deleteApp(tx, appId);
        if (!deleted) {
          throw new AiGatewayError(404, "not_found", "找不到指定的应用令牌记录");
        }
        await ctx.emit(
          tx,
          APP_REVOKED,
          { actorId, appSlug: current.appSlug },
          { subject: appId, traceId },
        );
      });
      return { ok: true };
    },

    async authenticateApp(authorization) {
      const token = extractBearerToken(authorization);
      if (token === undefined) return undefined;
      const digest = hashAppToken(token);
      const app = await repo.findAppByTokenHash(db, digest);
      if (app === undefined) return undefined;
      if (!constantTimeHashEquals(digest, app.tokenHash)) return undefined;
      scheduleLastUsedTouch(app);
      return {
        id: app.id,
        appSlug: app.appSlug,
        displayName: app.displayName,
        quotaDaily: app.quotaDaily,
      };
    },

    async whenIdle() {
      while (pendingTouches.size > 0) {
        await Promise.all(pendingTouches);
      }
    },
  };
}
