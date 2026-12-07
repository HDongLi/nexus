import { fieldInvalid } from "./codes.ts";
import { CONFIG_UPDATED } from "./events.ts";
import { DEFAULT_CONFIG, configChangesOf, normalizeCapability } from "./rules.ts";
import type { ConfigRow } from "./schema.ts";
import type { AiGatewayConfigShape, UpdateConfigPatch } from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 网关总配置服务（GW-07、GW-08，2026-12-06）。
 * 单行表（id = 1），启动时幂等补齐缺省行并装载内存快照；更新时单事务 SELECT ... FOR UPDATE 局部合并。
 */

export function toConfigShape(
  row: Pick<
    ConfigRow,
    "enabled" | "defaultProviderId" | "defaultCapability" | "strictModels" | "updatedAt"
  >,
): AiGatewayConfigShape {
  return {
    enabled: row.enabled,
    defaultProviderId: row.defaultProviderId,
    defaultCapability: row.defaultCapability,
    strictModels: row.strictModels,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface ConfigService {
  seedAndLoad(): Promise<void>;
  getConfig(): Promise<AiGatewayConfigShape>;
  updateConfig(
    actorId: string,
    patch: UpdateConfigPatch,
    traceId: string | undefined,
  ): Promise<AiGatewayConfigShape>;
}

export function createConfigService(
  ctx: AiGatewayContext,
  onTopologyChanged: () => void,
): ConfigService {
  const { db, repo } = ctx.deps;

  return {
    async seedAndLoad() {
      await repo.seedConfig(db, {
        id: 1,
        ...DEFAULT_CONFIG,
        updatedAt: ctx.now(),
      });
      await ctx.snapshot.reload();
    },

    async getConfig() {
      const row = await repo.readConfig(db);
      if (row === undefined) {
        return toConfigShape({ ...DEFAULT_CONFIG, updatedAt: ctx.now() });
      }
      return toConfigShape(row);
    },

    async updateConfig(actorId, patch, traceId) {
      let topologyChanged = false;
      const result = await db.transaction(async (tx) => {
        // 读配置抛错时事务作废、直接冒泡回 500，绝不拿缺省值覆盖（GW-08）。
        const existing = await repo.readConfigForUpdate(tx);
        const current = existing ?? { id: 1, ...DEFAULT_CONFIG, updatedAt: ctx.now() };

        if (patch.defaultProviderId !== undefined && patch.defaultProviderId !== null) {
          const provider = await repo.findProviderById(tx, patch.defaultProviderId);
          if (provider === undefined) {
            throw fieldInvalid("defaultProviderId", "指定的缺省供应商不存在");
          }
        }

        const nextDefaultCap =
          patch.defaultCapability === undefined
            ? current.defaultCapability
            : (normalizeCapability(patch.defaultCapability) ?? current.defaultCapability);

        if (patch.defaultCapability !== undefined) {
          const routes = await repo.listRoutes(tx);
          if (routes.length > 0 && !routes.some((r) => r.capability === nextDefaultCap)) {
            throw fieldInvalid("defaultCapability", "路由表非空时，缺省能力必须是已登记的能力名");
          }
        }

        const merged = {
          enabled: patch.enabled ?? current.enabled,
          defaultProviderId:
            patch.defaultProviderId === undefined
              ? current.defaultProviderId
              : patch.defaultProviderId,
          defaultCapability: nextDefaultCap,
          strictModels: patch.strictModels ?? current.strictModels,
        };

        const changes = configChangesOf(current, merged);
        if (changes === undefined) {
          return toConfigShape(current);
        }

        const now = ctx.now();
        const written = await repo.writeConfig(
          tx,
          { id: 1, ...merged, updatedAt: now },
          {
            ...(changes.enabled === undefined ? {} : { enabled: merged.enabled }),
            ...(changes.defaultProviderId === undefined
              ? {}
              : { defaultProviderId: merged.defaultProviderId }),
            ...(changes.defaultCapability === undefined
              ? {}
              : { defaultCapability: merged.defaultCapability }),
            ...(changes.strictModels === undefined ? {} : { strictModels: merged.strictModels }),
          },
        );
        await ctx.emit(tx, CONFIG_UPDATED, { actorId, changes }, { traceId });
        topologyChanged = changes.enabled !== undefined || changes.defaultProviderId !== undefined;
        return toConfigShape(written);
      });

      await ctx.snapshot.reload();
      if (topologyChanged) onTopologyChanged();
      return result;
    },
  };
}
