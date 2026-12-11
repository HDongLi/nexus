import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import {
  BRIDGE_GATEWAY_HEALTH_CHANGED,
  BRIDGE_GATEWAY_SYNCED,
  isGatewayTopologyOrHealthEvent,
  rowToGatewaySnapshotView,
  toBridgeRouteItem,
  toBridgeRouteParams,
  toNativeRouteParams,
} from "./gateway-mappers.ts";
import type { FaceBridgeOutboxRunner } from "./outbox.ts";
import type { FaceBridgeGatewayRepo } from "./repo-gateway.ts";
import type {
  ApplyBridgeAiGatewayRouteM2mInput,
  BridgeGatewayNodeSnapshotView,
  BridgeGatewayProviderItem,
  BridgeGatewayRouteItem,
  SyncBridgeAiGatewayTelemetryM2mInput,
} from "./routes-gateway.ts";
import type {
  FaceBridgeAiGatewayPort,
  FaceBridgeLog,
  FaceBridgePeerConfig,
  FaceBridgeRuntimeConfig,
  FaceBridgeTuning,
} from "./shared.ts";
import type { BridgeTransport } from "./transport.ts";

/**
 * 跨面 AI 网关遥测同步（Prod → Dev）、节点快照查询与模型路由签名下发（Dev → Prod）
 * （2026-12-10 T-0121，设计 3B §4.3）。
 */

export {
  BRIDGE_GATEWAY_HEALTH_CHANGED,
  BRIDGE_GATEWAY_SYNCED,
  toBridgeRouteParams,
  toNativeRouteParams,
};

export type DispatchAiGatewayRouteResult =
  | { kind: "ok"; nodeId: string; route: BridgeGatewayRouteItem }
  | { kind: "not_configured"; message: string }
  | { kind: "rejected"; status: 422; message: string }
  | { kind: "unreachable"; status: 502; message: string };

export type ApplyAiGatewayRouteM2mResult =
  | { kind: "ok"; applied: true; nodeId: string; route: BridgeGatewayRouteItem }
  | { kind: "node_mismatch" }
  | { kind: "not_configured" }
  | { kind: "invalid"; status: 400 | 404 | 422; code: string; message: string };

export interface FaceBridgeGatewayBridge {
  enqueueAiGatewayTelemetry(): Promise<void>;
  catchUpProdEvents(): Promise<void>;
  startProdWatcher(): Promise<void>;
  stopProdWatcher(): Promise<void>;
  syncAiGatewayTelemetryM2m(input: {
    headerNodeId: string;
    body: SyncBridgeAiGatewayTelemetryM2mInput;
    traceId?: string | undefined;
  }): Promise<{ kind: "ok"; synced: true } | { kind: "node_mismatch" }>;
  applyAiGatewayRouteM2m(input: {
    headerNodeId: string;
    body: ApplyBridgeAiGatewayRouteM2mInput;
    traceId?: string | undefined;
  }): Promise<ApplyAiGatewayRouteM2mResult>;
  listAiGatewayNodes(): Promise<BridgeGatewayNodeSnapshotView[]>;
  dispatchAiGatewayRoute(
    targetNode: string,
    input: ApplyBridgeAiGatewayRouteM2mInput,
  ): Promise<DispatchAiGatewayRouteResult>;
}

export function createFaceBridgeGatewayBridge(deps: {
  db: Db;
  config: FaceBridgeRuntimeConfig;
  peersMap: ReadonlyMap<string, FaceBridgePeerConfig>;
  gatewayRepo: FaceBridgeGatewayRepo;
  outbox: FaceBridgeOutboxRunner;
  transport: BridgeTransport;
  aiGateway?: FaceBridgeAiGatewayPort | undefined;
  includeLocalGateway?: boolean | undefined;
  eventLog?:
    | (Pick<EventLog, "emit"> & Partial<Pick<EventLog, "listAfter" | "subscribe" | "notify">>)
    | undefined;
  now: () => Date;
  log: FaceBridgeLog;
  tuning: FaceBridgeTuning;
}): FaceBridgeGatewayBridge {
  let lastProdEventId = 0;
  let unsubscribe: (() => void) | undefined;
  let catchUpInFlight: Promise<void> | null = null;
  let rerunNeeded = false;
  let stopping = false;

  const enqueueAiGatewayTelemetry = async (): Promise<void> => {
    if (deps.config.mode !== "prod" || deps.aiGateway === undefined || stopping) return;
    const snap = await deps.aiGateway.readSnapshot();
    const providers: BridgeGatewayProviderItem[] = snap.providers.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      models: [...p.models],
    }));
    const routes: BridgeGatewayRouteItem[] = snap.routes.map((r) =>
      toBridgeRouteItem(r, snap.providers),
    );
    await deps.outbox.enqueue({
      targetNode: "dev",
      kind: "ai_gateway_telemetry",
      dedupeKey: "ai_gateway_telemetry",
      payload: {
        sourceNode: deps.config.nodeId,
        overallHealth: snap.overallHealth,
        okProviders: snap.okProviders,
        totalProviders: snap.totalProviders,
        defaultCapability: snap.defaultCapability,
        strictModels: snap.strictModels,
        providers,
        routes,
        observedAt: deps.now().toISOString(),
      },
    });
  };

  const drainProdGatewayEvents = async (): Promise<void> => {
    if (
      deps.config.mode !== "prod" ||
      deps.eventLog?.listAfter === undefined ||
      deps.aiGateway === undefined ||
      stopping
    ) {
      return;
    }
    let sawChange = false;
    for (;;) {
      const batch = await deps.eventLog.listAfter({ afterId: lastProdEventId, limit: 100 });
      if (batch.length === 0) break;
      for (const ev of batch) {
        lastProdEventId = ev.id;
        if (isGatewayTopologyOrHealthEvent(ev.type)) sawChange = true;
      }
      if (batch.length < 100) break;
    }
    if (sawChange && !stopping) {
      await enqueueAiGatewayTelemetry();
    }
  };

  const catchUpProdEvents = (): Promise<void> => {
    if (stopping) return catchUpInFlight ?? Promise.resolve();
    if (catchUpInFlight !== null) {
      rerunNeeded = true;
      return catchUpInFlight;
    }
    catchUpInFlight = (async () => {
      do {
        rerunNeeded = false;
        await drainProdGatewayEvents();
      } while (rerunNeeded && !stopping);
    })()
      .catch((err: unknown) => {
        deps.log.warn({ err }, "扫描生产节点 AI 网关变更事件失败");
      })
      .finally(() => {
        catchUpInFlight = null;
      });
    return catchUpInFlight;
  };

  return {
    enqueueAiGatewayTelemetry,
    catchUpProdEvents,

    async startProdWatcher() {
      if (deps.config.mode !== "prod" || deps.aiGateway === undefined) return;
      stopping = false;
      await catchUpProdEvents();
      await enqueueAiGatewayTelemetry();
      if (deps.eventLog?.subscribe !== undefined && unsubscribe === undefined) {
        unsubscribe = deps.eventLog.subscribe(() => {
          void catchUpProdEvents();
        });
      }
    },

    async stopProdWatcher() {
      stopping = true;
      rerunNeeded = false;
      if (unsubscribe !== undefined) {
        unsubscribe();
        unsubscribe = undefined;
      }
      if (catchUpInFlight !== null) {
        await catchUpInFlight;
      }
    },

    async syncAiGatewayTelemetryM2m({ headerNodeId, body, traceId }) {
      if (body.sourceNode !== headerNodeId) return { kind: "node_mismatch" };
      const syncedAt = deps.now();
      const nowIso = syncedAt.toISOString();

      await deps.db.transaction(async (tx) => {
        const prev = await deps.gatewayRepo.findGatewaySnapshot(tx, headerNodeId);
        await deps.gatewayRepo.upsertGatewaySnapshot(tx, {
          nodeId: headerNodeId,
          overallHealth: body.overallHealth,
          okProviders: body.okProviders,
          totalProviders: body.totalProviders,
          defaultCapability: body.defaultCapability,
          strictModels: body.strictModels,
          providers: body.providers,
          routes: body.routes,
          observedAt: new Date(body.observedAt),
          syncedAt,
        });

        const healthChanged =
          prev !== undefined
            ? prev.overallHealth !== body.overallHealth
            : body.overallHealth === "degraded" || body.overallHealth === "down";

        if (healthChanged && deps.eventLog !== undefined) {
          await deps.eventLog.emit(
            {
              type: BRIDGE_GATEWAY_HEALTH_CHANGED,
              source: "face-bridge",
              subject: headerNodeId,
              payload: {
                nodeId: headerNodeId,
                from: prev?.overallHealth ?? "unknown",
                to: body.overallHealth,
                okProviders: body.okProviders,
                totalProviders: body.totalProviders,
              },
              occurredAt: nowIso,
              ...(traceId === undefined ? {} : { traceId }),
            },
            tx,
          );
        }

        if (deps.eventLog !== undefined) {
          await deps.eventLog.emit(
            {
              type: BRIDGE_GATEWAY_SYNCED,
              source: "face-bridge",
              subject: headerNodeId,
              payload: {
                nodeId: headerNodeId,
                overallHealth: body.overallHealth,
                okProviders: body.okProviders,
                totalProviders: body.totalProviders,
                routeCount: body.routes.length,
              },
              occurredAt: nowIso,
              ...(traceId === undefined ? {} : { traceId }),
            },
            tx,
          );
        }
      });

      deps.eventLog?.notify?.();
      return { kind: "ok", synced: true };
    },

    async applyAiGatewayRouteM2m({ headerNodeId, body, traceId }) {
      if (headerNodeId !== "dev") return { kind: "node_mismatch" };
      if (deps.aiGateway === undefined) return { kind: "not_configured" };

      const snapBefore = await deps.aiGateway.readSnapshot();
      let resolvedProviderId = body.providerId;
      if (resolvedProviderId === null && body.providerSlug != null && body.providerSlug !== "") {
        const slugLower = body.providerSlug.trim().toLowerCase();
        const found = snapBefore.providers.find((p) => p.slug === slugLower);
        if (found === undefined) {
          return {
            kind: "invalid",
            status: 422,
            code: "ai_gateway_field_invalid",
            message: `目标节点不存在短名为 "${body.providerSlug}" 的供应商`,
          };
        }
        resolvedProviderId = found.id;
      }

      const upserted = await deps.aiGateway.upsertRoute({
        actorId: body.actorId,
        capability: body.capability,
        providerId: resolvedProviderId,
        model: body.model,
        params: toNativeRouteParams(body.params),
        note: body.note,
        traceId,
      });
      if (upserted.kind === "invalid") {
        return {
          kind: "invalid",
          status: 422,
          code: upserted.code,
          message: upserted.message,
        };
      }

      deps.eventLog?.notify?.();
      const snapAfter = await deps.aiGateway.readSnapshot();
      await enqueueAiGatewayTelemetry();
      const nodeId = deps.config.mode === "prod" ? deps.config.nodeId : "local";
      return {
        kind: "ok",
        applied: true,
        nodeId,
        route: toBridgeRouteItem(upserted.route, snapAfter.providers),
      };
    },

    async listAiGatewayNodes() {
      const rows = await deps.gatewayRepo.listGatewaySnapshots(deps.db);
      const views = rows.map(rowToGatewaySnapshotView);
      if (
        deps.includeLocalGateway === true &&
        deps.aiGateway !== undefined &&
        !views.some((v) => v.nodeId === "local")
      ) {
        const snap = await deps.aiGateway.readSnapshot();
        const nowIso = deps.now().toISOString();
        views.unshift({
          nodeId: "local",
          overallHealth: snap.overallHealth,
          okProviders: snap.okProviders,
          totalProviders: snap.totalProviders,
          defaultCapability: snap.defaultCapability,
          strictModels: snap.strictModels,
          providers: snap.providers.map((p) => ({
            id: p.id,
            slug: p.slug,
            name: p.name,
            models: [...p.models],
          })),
          routes: snap.routes.map((r) => toBridgeRouteItem(r, snap.providers)),
          observedAt: nowIso,
          syncedAt: nowIso,
        });
      }
      return views;
    },

    async dispatchAiGatewayRoute(targetNode, input) {
      if (deps.config.mode !== "dev") {
        return { kind: "not_configured", message: "当前节点未启用研发中枢跨面协同桥" };
      }
      const peer = deps.peersMap.get(targetNode);
      if (peer === undefined || peer.baseUrl === undefined) {
        return {
          kind: "not_configured",
          message: `未配置生产节点 "${targetNode}" 的跨面回连地址`,
        };
      }
      try {
        const reply = await deps.transport({
          baseUrl: peer.baseUrl,
          endpointPath: "/api/v1/bridge/m2m/ai-gateway-routes",
          senderNodeId: "dev",
          sharedSecret: peer.sharedSecret,
          body: input,
          now: deps.now,
          maxResponseBytes: deps.tuning.maxBodyBytes,
        });
        if (reply.status >= 200 && reply.status < 300) {
          const data = reply.json as
            | { nodeId?: string; route?: BridgeGatewayRouteItem }
            | undefined;
          if (data?.route !== undefined) {
            return { kind: "ok", nodeId: data.nodeId ?? targetNode, route: data.route };
          }
        }
        const errMessage =
          (reply.json as { error?: { message?: string } } | undefined)?.error?.message ??
          `目标生产节点返回 HTTP ${String(reply.status)}`;
        if (reply.status === 400 || reply.status === 404 || reply.status === 422) {
          return { kind: "rejected", status: 422, message: errMessage };
        }
        return { kind: "unreachable", status: 502, message: errMessage };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "跨面网络传输异常";
        return { kind: "unreachable", status: 502, message: msg };
      }
    },
  };
}
