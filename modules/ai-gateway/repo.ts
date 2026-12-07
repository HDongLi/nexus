import type { Executor, Tx } from "@nexus/db";
import { asc, eq, sql } from "drizzle-orm";
import {
  aiGatewayApps,
  aiGatewayConfig,
  aiGatewayProviders,
  aiGatewayRoutes,
  type AppRow,
  type ConfigRow,
  type NewAppRow,
  type NewConfigRow,
  type NewProviderRow,
  type NewRouteRow,
  type ProviderRow,
  type RouteParamsJson,
  type RouteRow,
} from "./schema.ts";

/**
 * 配置、供应商、路由与应用的全部 SQL（铁律 4：SQL 仅存于 repo*.ts 与 schema.ts，2026-12-06）。
 */

export interface ConfigColumns {
  enabled?: boolean;
  defaultProviderId?: string | null;
  defaultCapability?: string;
  strictModels?: boolean;
}

export interface ProviderPatchColumns {
  name?: string;
  baseUrl?: string;
  apiKeyEnvVar?: string;
  supportsStreamUsage?: boolean;
  models?: string[];
}

export interface AppPatchColumns {
  displayName?: string;
  quotaDaily?: number | null;
}

export interface AiGatewayRepo {
  readConfig(ex: Executor): Promise<ConfigRow | undefined>;
  readConfigForUpdate(tx: Tx): Promise<ConfigRow | undefined>;
  seedConfig(ex: Executor, row: NewConfigRow): Promise<void>;
  writeConfig(tx: Tx, merged: NewConfigRow, columns: ConfigColumns): Promise<ConfigRow>;

  listProviders(ex: Executor): Promise<ProviderRow[]>;
  findProviderById(ex: Executor, id: string): Promise<ProviderRow | undefined>;
  findProviderByIdForUpdate(tx: Tx, id: string): Promise<ProviderRow | undefined>;
  findProviderBySlugLower(ex: Executor, slugLower: string): Promise<ProviderRow | undefined>;
  insertProvider(tx: Tx, row: NewProviderRow): Promise<ProviderRow>;
  updateProvider(
    tx: Tx,
    id: string,
    patch: ProviderPatchColumns,
    updatedAt: Date,
  ): Promise<ProviderRow | undefined>;
  deleteProvider(tx: Tx, id: string): Promise<boolean>;

  listRoutes(ex: Executor): Promise<RouteRow[]>;
  findRoute(ex: Executor, capability: string): Promise<RouteRow | undefined>;
  upsertRoute(
    tx: Tx,
    row: NewRouteRow,
    update: {
      providerId: string | null;
      model: string;
      params: RouteParamsJson;
      note: string;
      updatedAt: Date;
    },
  ): Promise<RouteRow>;
  deleteRoute(tx: Tx, capability: string): Promise<boolean>;

  listApps(ex: Executor): Promise<AppRow[]>;
  findAppById(ex: Executor, id: string): Promise<AppRow | undefined>;
  findAppByIdForUpdate(tx: Tx, id: string): Promise<AppRow | undefined>;
  findAppBySlugLower(ex: Executor, appSlugLower: string): Promise<AppRow | undefined>;
  findAppByTokenHash(ex: Executor, tokenHash: string): Promise<AppRow | undefined>;
  insertApp(tx: Tx, row: NewAppRow): Promise<AppRow>;
  updateApp(
    tx: Tx,
    id: string,
    patch: AppPatchColumns,
    updatedAt: Date,
  ): Promise<AppRow | undefined>;
  rotateAppToken(
    tx: Tx,
    id: string,
    tokenHash: string,
    tokenPrefix: string,
    updatedAt: Date,
  ): Promise<AppRow | undefined>;
  deleteApp(tx: Tx, id: string): Promise<boolean>;
  touchAppLastUsed(ex: Executor, id: string, at: Date): Promise<void>;
}

export function createAiGatewayRepo(): AiGatewayRepo {
  return {
    async readConfig(ex) {
      const rows = await ex.select().from(aiGatewayConfig).where(eq(aiGatewayConfig.id, 1));
      return rows[0];
    },
    async readConfigForUpdate(tx) {
      const rows = await tx
        .select()
        .from(aiGatewayConfig)
        .where(eq(aiGatewayConfig.id, 1))
        .for("update");
      return rows[0];
    },
    async seedConfig(ex, row) {
      await ex
        .insert(aiGatewayConfig)
        .values(row)
        .onConflictDoNothing({ target: aiGatewayConfig.id });
    },
    async writeConfig(tx, merged, columns) {
      const rows = await tx
        .insert(aiGatewayConfig)
        .values(merged)
        .onConflictDoUpdate({
          target: aiGatewayConfig.id,
          set: {
            ...(columns.enabled === undefined ? {} : { enabled: columns.enabled }),
            ...(columns.defaultProviderId === undefined
              ? {}
              : { defaultProviderId: columns.defaultProviderId }),
            ...(columns.defaultCapability === undefined
              ? {}
              : { defaultCapability: columns.defaultCapability }),
            ...(columns.strictModels === undefined ? {} : { strictModels: columns.strictModels }),
            updatedAt: merged.updatedAt,
          },
        })
        .returning();
      const written = rows[0];
      if (!written) throw new Error("配置写入后未能读回");
      return written;
    },

    listProviders(ex) {
      return ex
        .select()
        .from(aiGatewayProviders)
        .orderBy(asc(aiGatewayProviders.createdAt), asc(aiGatewayProviders.id));
    },
    async findProviderById(ex, id) {
      const rows = await ex.select().from(aiGatewayProviders).where(eq(aiGatewayProviders.id, id));
      return rows[0];
    },
    async findProviderByIdForUpdate(tx, id) {
      const rows = await tx
        .select()
        .from(aiGatewayProviders)
        .where(eq(aiGatewayProviders.id, id))
        .for("update");
      return rows[0];
    },
    async findProviderBySlugLower(ex, slugLower) {
      const rows = await ex
        .select()
        .from(aiGatewayProviders)
        .where(eq(sql`lower(${aiGatewayProviders.slug})`, slugLower));
      return rows[0];
    },
    async insertProvider(tx, row) {
      const rows = await tx.insert(aiGatewayProviders).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("供应商插入后未能读回");
      return created;
    },
    async updateProvider(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(aiGatewayProviders)
        .set({
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.baseUrl === undefined ? {} : { baseUrl: patch.baseUrl }),
          ...(patch.apiKeyEnvVar === undefined ? {} : { apiKeyEnvVar: patch.apiKeyEnvVar }),
          ...(patch.supportsStreamUsage === undefined
            ? {}
            : { supportsStreamUsage: patch.supportsStreamUsage }),
          ...(patch.models === undefined ? {} : { models: patch.models }),
          updatedAt,
        })
        .where(eq(aiGatewayProviders.id, id))
        .returning();
      return rows[0];
    },
    async deleteProvider(tx, id) {
      const rows = await tx
        .delete(aiGatewayProviders)
        .where(eq(aiGatewayProviders.id, id))
        .returning();
      return rows.length > 0;
    },

    listRoutes(ex) {
      return ex.select().from(aiGatewayRoutes).orderBy(asc(aiGatewayRoutes.capability));
    },
    async findRoute(ex, capability) {
      const rows = await ex
        .select()
        .from(aiGatewayRoutes)
        .where(eq(aiGatewayRoutes.capability, capability));
      return rows[0];
    },
    async upsertRoute(tx, row, update) {
      const rows = await tx
        .insert(aiGatewayRoutes)
        .values(row)
        .onConflictDoUpdate({
          target: aiGatewayRoutes.capability,
          set: update,
        })
        .returning();
      const written = rows[0];
      if (!written) throw new Error("路由写入后未能读回");
      return written;
    },
    async deleteRoute(tx, capability) {
      const rows = await tx
        .delete(aiGatewayRoutes)
        .where(eq(aiGatewayRoutes.capability, capability))
        .returning();
      return rows.length > 0;
    },

    listApps(ex) {
      return ex
        .select()
        .from(aiGatewayApps)
        .orderBy(asc(aiGatewayApps.createdAt), asc(aiGatewayApps.id));
    },
    async findAppById(ex, id) {
      const rows = await ex.select().from(aiGatewayApps).where(eq(aiGatewayApps.id, id));
      return rows[0];
    },
    async findAppByIdForUpdate(tx, id) {
      const rows = await tx
        .select()
        .from(aiGatewayApps)
        .where(eq(aiGatewayApps.id, id))
        .for("update");
      return rows[0];
    },
    async findAppBySlugLower(ex, appSlugLower) {
      const rows = await ex
        .select()
        .from(aiGatewayApps)
        .where(eq(sql`lower(${aiGatewayApps.appSlug})`, appSlugLower));
      return rows[0];
    },
    async findAppByTokenHash(ex, tokenHash) {
      const rows = await ex
        .select()
        .from(aiGatewayApps)
        .where(eq(aiGatewayApps.tokenHash, tokenHash));
      return rows[0];
    },
    async insertApp(tx, row) {
      const rows = await tx.insert(aiGatewayApps).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("应用插入后未能读回");
      return created;
    },
    async updateApp(tx, id, patch, updatedAt) {
      const rows = await tx
        .update(aiGatewayApps)
        .set({
          ...(patch.displayName === undefined ? {} : { displayName: patch.displayName }),
          ...(patch.quotaDaily === undefined ? {} : { quotaDaily: patch.quotaDaily }),
          updatedAt,
        })
        .where(eq(aiGatewayApps.id, id))
        .returning();
      return rows[0];
    },
    async rotateAppToken(tx, id, tokenHash, tokenPrefix, updatedAt) {
      const rows = await tx
        .update(aiGatewayApps)
        .set({ tokenHash, tokenPrefix, updatedAt })
        .where(eq(aiGatewayApps.id, id))
        .returning();
      return rows[0];
    },
    async deleteApp(tx, id) {
      const rows = await tx.delete(aiGatewayApps).where(eq(aiGatewayApps.id, id)).returning();
      return rows.length > 0;
    },
    async touchAppLastUsed(ex, id, at) {
      await ex.update(aiGatewayApps).set({ lastUsedAt: at }).where(eq(aiGatewayApps.id, id));
    },
  };
}
