import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { AiGatewayError, aiGatewayErrorCodes, fieldInvalid } from "./codes.ts";
import { PROVIDER_CREATED, PROVIDER_DELETED, PROVIDER_UPDATED } from "./events.ts";
import { discoverProviderModels } from "./providers-discover.ts";
import {
  isCredentialSet,
  lexCompare,
  normalizeBaseUrl,
  normalizeModels,
  normalizeSlug,
  providerChangesOf,
} from "./rules.ts";
import type { ProviderRow, RouteRow } from "./schema.ts";
import type {
  AiGatewayProviderShape,
  CreateProviderInput,
  DiscoverModelsInput,
  DiscoverModelsResult,
  UpdateProviderPatch,
} from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 上游供应商 CRUD（GW-09..GW-14，2026-12-06）。
 * 按表单现值拉取模型清单在 providers-discover.ts。
 */

function toProviderShape(
  ctx: AiGatewayContext,
  row: ProviderRow,
  defaultProviderId: string | null,
  routes: readonly RouteRow[],
): AiGatewayProviderShape {
  const referencedCapabilities = routes
    .filter((r) => r.providerId === row.id)
    .map((r) => r.capability)
    .sort(lexCompare);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    baseUrl: row.baseUrl,
    apiKeyEnvVar: row.apiKeyEnvVar,
    credentialSet: isCredentialSet(row.apiKeyEnvVar, ctx.deps.env),
    supportsStreamUsage: row.supportsStreamUsage,
    models: row.models,
    isDefault: defaultProviderId === row.id,
    referencedCapabilities,
    referencedByCount: referencedCapabilities.length,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface ProvidersService {
  listProviders(): Promise<AiGatewayProviderShape[]>;
  createProvider(
    actorId: string,
    input: CreateProviderInput,
    traceId: string | undefined,
  ): Promise<AiGatewayProviderShape>;
  updateProvider(
    actorId: string,
    providerId: string,
    patch: UpdateProviderPatch,
    traceId: string | undefined,
  ): Promise<AiGatewayProviderShape>;
  deleteProvider(
    actorId: string,
    providerId: string,
    traceId: string | undefined,
  ): Promise<{ ok: true }>;
  discoverModels(input: DiscoverModelsInput, signal?: AbortSignal): Promise<DiscoverModelsResult>;
}

export function createProvidersService(
  ctx: AiGatewayContext,
  onTopologyChanged: () => void,
): ProvidersService {
  const { db, repo } = ctx.deps;

  return {
    async listProviders() {
      const [configRow, providers, routes] = await Promise.all([
        repo.readConfig(db),
        repo.listProviders(db),
        repo.listRoutes(db),
      ]);
      const defaultProviderId = configRow?.defaultProviderId ?? null;
      return providers.map((row) => toProviderShape(ctx, row, defaultProviderId, routes));
    },

    async createProvider(actorId, input, traceId) {
      const slug = normalizeSlug(input.slug);
      if (slug === undefined) throw fieldInvalid("slug", "供应商短名格式不合法");
      const name = input.name.trim();
      const baseUrl = normalizeBaseUrl(input.baseUrl);
      const apiKeyEnvVar = input.apiKeyEnvVar ?? "";
      const supportsStreamUsage = input.supportsStreamUsage ?? true;
      const models = normalizeModels(input.models ?? []);
      const now = ctx.now();

      const created = await db.transaction(async (tx) => {
        const dup = await repo.findProviderBySlugLower(tx, slug);
        if (dup !== undefined) {
          throw new AiGatewayError(
            409,
            aiGatewayErrorCodes.providerSlugTaken,
            `供应商短名 "${slug}" 已存在`,
          );
        }
        let inserted: ProviderRow;
        try {
          inserted = await repo.insertProvider(tx, {
            id: randomUUID(),
            slug,
            name,
            baseUrl,
            apiKeyEnvVar,
            supportsStreamUsage,
            models,
            createdAt: now,
            updatedAt: now,
          });
        } catch (err: unknown) {
          if (isUniqueViolation(err)) {
            throw new AiGatewayError(
              409,
              aiGatewayErrorCodes.providerSlugTaken,
              `供应商短名 "${slug}" 已存在`,
            );
          }
          throw err;
        }
        await ctx.emit(
          tx,
          PROVIDER_CREATED,
          {
            actorId,
            slug: inserted.slug,
            name: inserted.name,
            baseUrl: inserted.baseUrl,
            apiKeyEnvVar: inserted.apiKeyEnvVar,
            supportsStreamUsage: inserted.supportsStreamUsage,
            modelCount: inserted.models.length,
          },
          { subject: inserted.id, traceId },
        );
        return inserted;
      });

      const snap = await ctx.snapshot.reload();
      return toProviderShape(ctx, created, snap.config.defaultProviderId, snap.routes);
    },

    async updateProvider(actorId, providerId, patch, traceId) {
      let probeWakeNeeded = false;
      const updated = await db.transaction(async (tx) => {
        const current = await repo.findProviderByIdForUpdate(tx, providerId);
        if (current === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的上游供应商");
        }
        const configRow = await repo.readConfig(tx);
        const routes = await repo.listRoutes(tx);
        const defaultProviderId = configRow?.defaultProviderId ?? null;

        const merged = {
          name: patch.name === undefined ? current.name : patch.name.trim(),
          baseUrl: patch.baseUrl === undefined ? current.baseUrl : normalizeBaseUrl(patch.baseUrl),
          apiKeyEnvVar: patch.apiKeyEnvVar ?? current.apiKeyEnvVar,
          supportsStreamUsage: patch.supportsStreamUsage ?? current.supportsStreamUsage,
          models: patch.models === undefined ? current.models : normalizeModels(patch.models),
        };
        const changes = providerChangesOf(current, merged);
        if (changes === undefined) {
          return toProviderShape(ctx, current, defaultProviderId, routes);
        }

        // 目录权威双向守恒（GW-13）：新清单非空时检查全部解析到该供应商的路由。
        if (changes.models !== undefined && merged.models.length > 0) {
          const allowedSet = new Set(merged.models);
          const isDefault = defaultProviderId === providerId;
          const conflicted = routes
            .filter(
              (r) =>
                (r.providerId === providerId || (isDefault && r.providerId === null)) &&
                !allowedSet.has(r.model),
            )
            .map((r) => r.capability)
            .sort(lexCompare);
          if (conflicted.length > 0) {
            throw new AiGatewayError(
              409,
              aiGatewayErrorCodes.providerModelsConflict,
              `新模型清单未包含现有能力路由正在使用的模型（${conflicted.join("、")}）`,
              { capabilities: conflicted },
            );
          }
        }

        const saved = await repo.updateProvider(
          tx,
          providerId,
          {
            ...(changes.name === undefined ? {} : { name: merged.name }),
            ...(changes.baseUrl === undefined ? {} : { baseUrl: merged.baseUrl }),
            ...(changes.apiKeyEnvVar === undefined ? {} : { apiKeyEnvVar: merged.apiKeyEnvVar }),
            ...(changes.supportsStreamUsage === undefined
              ? {}
              : { supportsStreamUsage: merged.supportsStreamUsage }),
            ...(changes.models === undefined ? {} : { models: merged.models }),
          },
          ctx.now(),
        );
        if (saved === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的上游供应商");
        }
        await ctx.emit(
          tx,
          PROVIDER_UPDATED,
          { actorId, slug: current.slug, changes },
          { subject: providerId, traceId },
        );
        probeWakeNeeded = changes.baseUrl !== undefined || changes.apiKeyEnvVar !== undefined;
        return toProviderShape(ctx, saved, defaultProviderId, routes);
      });

      await ctx.snapshot.reload();
      if (probeWakeNeeded) onTopologyChanged();
      return updated;
    },

    async deleteProvider(actorId, providerId, traceId) {
      await db.transaction(async (tx) => {
        const current = await repo.findProviderByIdForUpdate(tx, providerId);
        if (current === undefined) {
          throw new AiGatewayError(404, "not_found", "找不到指定的上游供应商");
        }
        const configRow = await repo.readConfig(tx);
        const routes = await repo.listRoutes(tx);
        const isDefault = configRow?.defaultProviderId === providerId;
        const capabilities = routes
          .filter((r) => r.providerId === providerId)
          .map((r) => r.capability)
          .sort(lexCompare);
        if (isDefault || capabilities.length > 0) {
          throw new AiGatewayError(
            409,
            aiGatewayErrorCodes.providerInUse,
            "该供应商仍被设为缺省供应商或正被能力路由引用，无法删除",
            { isDefault, capabilities },
          );
        }
        try {
          const deleted = await repo.deleteProvider(tx, providerId);
          if (!deleted) throw new AiGatewayError(404, "not_found", "找不到指定的上游供应商");
        } catch (err: unknown) {
          if (isForeignKeyViolation(err)) {
            throw new AiGatewayError(
              409,
              aiGatewayErrorCodes.providerInUse,
              "该供应商仍被引用，无法删除",
              { isDefault, capabilities },
            );
          }
          throw err;
        }
        await ctx.emit(
          tx,
          PROVIDER_DELETED,
          { actorId, slug: current.slug },
          { subject: providerId, traceId },
        );
      });

      await ctx.snapshot.reload();
      return { ok: true };
    },

    discoverModels: (input, signal) => discoverProviderModels(ctx, input, signal),
  };
}
