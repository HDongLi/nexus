import { AiGatewayError, aiGatewayErrorCodes, fieldInvalid } from "./codes.ts";
import { CONFIG_UPDATED, ROUTE_DELETED, ROUTE_UPSERTED } from "./events.ts";
import { probeGatewayRoute } from "./routing-probe.ts";
import {
  DEFAULT_CONFIG,
  cleanRouteParams,
  normalizeCapability,
  routeParamsEqual,
} from "./rules.ts";
import type { RouteRow } from "./schema.ts";
import type {
  AiGatewayRouteShape,
  ProbeRouteInput,
  ProbeRouteResult,
  UpsertRouteInput,
} from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 能力路由表管理（GW-18..GW-20，2026-12-06）。
 * 单令牌探针在 routing-probe.ts。
 */

function toRouteShape(row: RouteRow): AiGatewayRouteShape {
  return {
    capability: row.capability,
    model: row.model,
    providerId: row.providerId,
    params: cleanRouteParams(row.params),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface RoutingService {
  listRoutes(): Promise<{
    routes: AiGatewayRouteShape[];
    defaultCapability: string;
    strictModels: boolean;
  }>;
  upsertRoute(
    actorId: string,
    capabilityRaw: string,
    input: UpsertRouteInput,
    traceId: string | undefined,
  ): Promise<AiGatewayRouteShape>;
  deleteRoute(
    actorId: string,
    capabilityRaw: string,
    traceId: string | undefined,
  ): Promise<{ ok: true }>;
  probeRoute(
    input: ProbeRouteInput,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ProbeRouteResult>;
}

export function createRoutingService(
  ctx: AiGatewayContext,
  onTopologyChanged: () => void,
): RoutingService {
  const { db, repo } = ctx.deps;

  return {
    async listRoutes() {
      const [configRow, routes] = await Promise.all([repo.readConfig(db), repo.listRoutes(db)]);
      return {
        routes: routes.map(toRouteShape),
        defaultCapability: configRow?.defaultCapability ?? DEFAULT_CONFIG.defaultCapability,
        strictModels: configRow?.strictModels ?? DEFAULT_CONFIG.strictModels,
      };
    },

    async upsertRoute(actorId, capabilityRaw, input, traceId) {
      const capability = normalizeCapability(capabilityRaw);
      if (capability === undefined) throw fieldInvalid("capability", "能力名格式不合法");
      const model = input.model.trim();
      const providerId = input.providerId ?? null;
      const params = cleanRouteParams(input.params);
      const note = (input.note ?? "").trim();

      let changed = false;
      const saved = await db.transaction(async (tx) => {
        // 锁定总配置行，保证空表首条写入自动对准 defaultCapability 与目录校验原子一致（GW-19、GW-20）。
        const configRow = (await repo.readConfigForUpdate(tx)) ?? {
          id: 1,
          ...DEFAULT_CONFIG,
          updatedAt: ctx.now(),
        };
        if (providerId !== null) {
          const explicit = await repo.findProviderById(tx, providerId);
          if (explicit === undefined) {
            throw fieldInvalid("providerId", "指定的供应商不存在");
          }
        }
        const effectiveProviderId = providerId ?? configRow.defaultProviderId;
        if (effectiveProviderId !== null) {
          const effective = await repo.findProviderById(tx, effectiveProviderId);
          if (
            effective !== undefined &&
            effective.models.length > 0 &&
            !effective.models.includes(model)
          ) {
            throw fieldInvalid(
              "model",
              `模型 "${model}" 不在供应商 "${effective.slug}" 的模型清单中`,
            );
          }
        }

        const existingRoutes = await repo.listRoutes(tx);
        const existing = existingRoutes.find((r) => r.capability === capability);
        if (
          existing !== undefined &&
          existing.model === model &&
          existing.providerId === providerId &&
          existing.note === note &&
          routeParamsEqual(cleanRouteParams(existing.params), params)
        ) {
          return toRouteShape(existing);
        }

        const now = ctx.now();
        const written = await repo.upsertRoute(
          tx,
          { capability, providerId, model, params, note, createdAt: now, updatedAt: now },
          { providerId, model, params, note, updatedAt: now },
        );
        await ctx.emit(
          tx,
          ROUTE_UPSERTED,
          {
            actorId,
            created: existing === undefined,
            model: written.model,
            providerId: written.providerId,
            params: cleanRouteParams(written.params),
          },
          { subject: capability, traceId },
        );

        // GW-20：路由表原为空、首条写入且 defaultCapability 不同，同事务自动对准并发配置更新事件。
        if (existingRoutes.length === 0 && configRow.defaultCapability !== capability) {
          await repo.writeConfig(
            tx,
            {
              id: 1,
              enabled: configRow.enabled,
              defaultProviderId: configRow.defaultProviderId,
              defaultCapability: capability,
              strictModels: configRow.strictModels,
              updatedAt: now,
            },
            { defaultCapability: capability },
          );
          await ctx.emit(
            tx,
            CONFIG_UPDATED,
            {
              actorId,
              changes: {
                defaultCapability: { from: configRow.defaultCapability, to: capability },
              },
            },
            { traceId },
          );
        }

        changed = true;
        return toRouteShape(written);
      });

      if (changed) {
        await ctx.snapshot.reload();
        onTopologyChanged();
      }
      return saved;
    },

    async deleteRoute(actorId, capabilityRaw, traceId) {
      const capability = normalizeCapability(capabilityRaw);
      if (capability === undefined) throw fieldInvalid("capability", "能力名格式不合法");

      await db.transaction(async (tx) => {
        const configRow = (await repo.readConfigForUpdate(tx)) ?? {
          id: 1,
          ...DEFAULT_CONFIG,
          updatedAt: ctx.now(),
        };
        const routes = await repo.listRoutes(tx);
        const existing = routes.find((r) => r.capability === capability);
        if (existing === undefined) {
          throw new AiGatewayError(404, "not_found", `找不到能力路由 "${capability}"`);
        }
        if (configRow.defaultCapability === capability && routes.length > 1) {
          throw new AiGatewayError(
            409,
            aiGatewayErrorCodes.defaultCapabilityInUse,
            `路由表仍有其他能力时不可删除当前缺省能力 "${capability}"，请先切换缺省能力`,
            { defaultCapability: capability, remainingCount: routes.length - 1 },
          );
        }
        const deleted = await repo.deleteRoute(tx, capability);
        if (!deleted) {
          throw new AiGatewayError(404, "not_found", `找不到能力路由 "${capability}"`);
        }
        await ctx.emit(
          tx,
          ROUTE_DELETED,
          { actorId, capability },
          { subject: capability, traceId },
        );
      });

      await ctx.snapshot.reload();
      onTopologyChanged();
      return { ok: true };
    },

    probeRoute: (input, requestId, signal) => probeGatewayRoute(ctx, input, requestId, signal),
  };
}
