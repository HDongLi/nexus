import type {
  BridgeGatewayNodeSnapshotView,
  BridgeGatewayOverallHealth,
  BridgeGatewayProviderItem,
  BridgeGatewayRouteItem,
  BridgeGatewayRouteParams,
} from "./routes-gateway.ts";
import type { GatewaySnapshotRow } from "./schema.ts";
import type {
  LocalGatewayProviderSummary,
  LocalGatewayRouteNativeParams,
  LocalGatewayRouteSummary,
} from "./shared.ts";

/**
 * 跨面 AI 网关路由参数无损双向映射与快照视图转换纯函数（2026-12-10 T-0121，设计 3B §4.3）。
 * 将 { temperature, top_p, max_tokens } 与跨面契约 { temperature, topP, maxOutput } 无损互转。
 */

export const BRIDGE_GATEWAY_HEALTH_CHANGED = "face-bridge.gateway.health-changed" as const;
export const BRIDGE_GATEWAY_SYNCED = "face-bridge.gateway.synced" as const;

export function toBridgeRouteParams(
  native: LocalGatewayRouteNativeParams | undefined,
): BridgeGatewayRouteParams {
  if (native === undefined) return {};
  return {
    ...(native.temperature === undefined ? {} : { temperature: native.temperature }),
    ...(native.top_p === undefined ? {} : { topP: native.top_p }),
    ...(native.max_tokens === undefined ? {} : { maxOutput: native.max_tokens }),
  };
}

export function toNativeRouteParams(
  bridge: BridgeGatewayRouteParams | undefined,
): LocalGatewayRouteNativeParams | undefined {
  if (bridge === undefined) return undefined;
  return {
    ...(bridge.temperature === undefined ? {} : { temperature: bridge.temperature }),
    ...(bridge.topP === undefined ? {} : { top_p: bridge.topP }),
    ...(bridge.maxOutput === undefined ? {} : { max_tokens: bridge.maxOutput }),
  };
}

export function toBridgeRouteItem(
  route: LocalGatewayRouteSummary,
  providers: readonly LocalGatewayProviderSummary[],
): BridgeGatewayRouteItem {
  const providerSlug =
    route.providerId === null
      ? null
      : (providers.find((p) => p.id === route.providerId)?.slug ?? null);
  return {
    capability: route.capability,
    model: route.model,
    providerId: route.providerId,
    providerSlug,
    params: toBridgeRouteParams(route.params),
    note: route.note,
    updatedAt: route.updatedAt,
  };
}

export function rowToGatewaySnapshotView(row: GatewaySnapshotRow): BridgeGatewayNodeSnapshotView {
  return {
    nodeId: row.nodeId,
    overallHealth: row.overallHealth as BridgeGatewayOverallHealth,
    okProviders: row.okProviders,
    totalProviders: row.totalProviders,
    defaultCapability: row.defaultCapability,
    strictModels: row.strictModels,
    providers: (Array.isArray(row.providers) ? row.providers : []) as BridgeGatewayProviderItem[],
    routes: (Array.isArray(row.routes) ? row.routes : []) as BridgeGatewayRouteItem[],
    observedAt: row.observedAt.toISOString(),
    syncedAt: row.syncedAt.toISOString(),
  };
}

export function isGatewayTopologyOrHealthEvent(type: string): boolean {
  return (
    type === "ai-gateway.health.changed" ||
    type === "ai-gateway.config.updated" ||
    type.startsWith("ai-gateway.route.") ||
    type.startsWith("ai-gateway.provider.")
  );
}
