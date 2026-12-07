import { createAppsService, type AppsService } from "./apps.ts";
import { createConfigService, type ConfigService } from "./config.ts";
import { createGatewayProber, type GatewayProber } from "./prober.ts";
import { createProvidersService, type ProvidersService } from "./providers.ts";
import { createRelayService, type RelayService } from "./relay.ts";
import { createRoutingService, type RoutingService } from "./routing.ts";
import { createBoundedSemaphore, type SemaphoreSnapshot } from "./semaphore.ts";
import {
  createAiGatewayContext,
  createSnapshotStore,
  resolveAiGatewayDeps,
  type AiGatewayDeps,
  type AiGatewayLimits,
} from "./shared.ts";
import { createUsageService, type UsageService } from "./usage.ts";

/**
 * AI 网关薄门面服务（铁律 8：service.ts 严格 ≤ 300 行，2026-12-06）。
 * 只做依赖装配、生命周期串联与方法分派，业务逻辑全部下沉到各职责文件。
 */

export interface AiGatewayService
  extends
    Pick<ConfigService, "getConfig" | "updateConfig">,
    Pick<
      ProvidersService,
      "listProviders" | "createProvider" | "updateProvider" | "deleteProvider" | "discoverModels"
    >,
    Pick<RoutingService, "listRoutes" | "upsertRoute" | "deleteRoute" | "probeRoute">,
    Pick<
      AppsService,
      "listApps" | "createApp" | "updateApp" | "rotateAppToken" | "revokeApp" | "authenticateApp"
    >,
    Pick<RelayService, "getCapabilities" | "relayModels" | "relayPost">,
    Pick<UsageService, "getUsage" | "listUsageRecords" | "runSweep">,
    Pick<GatewayProber, "health" | "runRound"> {
  readonly limits: Readonly<AiGatewayLimits>;
  start(): Promise<void>;
  shutdown(): Promise<void>;
  whenIdle(): Promise<void>;
  semaphoreSnapshot(): SemaphoreSnapshot;
}

export function createAiGatewayService(input: AiGatewayDeps): AiGatewayService {
  const deps = resolveAiGatewayDeps(input);
  const snapshot = createSnapshotStore(deps);
  const shutdownController = new AbortController();
  let stopping = false;

  const ctx = createAiGatewayContext(deps, snapshot, {
    signal: shutdownController.signal,
    isStopping: () => stopping,
  });

  const prober = createGatewayProber(ctx);
  const onTopologyChanged = (): void => {
    prober.wake();
  };

  const config = createConfigService(ctx, onTopologyChanged);
  const providers = createProvidersService(ctx, onTopologyChanged);
  const routing = createRoutingService(ctx, onTopologyChanged);
  const apps = createAppsService(ctx);
  const usage = createUsageService(ctx);
  const semaphore = createBoundedSemaphore(deps.limits.concurrency, deps.tuning.maxQueued);
  const relay = createRelayService(ctx, semaphore);

  return {
    limits: deps.limits,

    async start() {
      await config.seedAndLoad();
      prober.start();
      usage.startSweeper();
    },

    async shutdown() {
      stopping = true;
      shutdownController.abort();
      await prober.shutdown();
      await usage.shutdown();
      await relay.shutdownWait();
      await apps.whenIdle();
    },

    async whenIdle() {
      await prober.whenIdle();
      await usage.whenIdle();
      await relay.whenIdle();
      await apps.whenIdle();
    },

    semaphoreSnapshot: () => semaphore.snapshot(),

    getConfig: () => config.getConfig(),
    updateConfig: (actorId, patch, traceId) => config.updateConfig(actorId, patch, traceId),

    listProviders: () => providers.listProviders(),
    createProvider: (actorId, body, traceId) => providers.createProvider(actorId, body, traceId),
    updateProvider: (actorId, id, patch, traceId) =>
      providers.updateProvider(actorId, id, patch, traceId),
    deleteProvider: (actorId, id, traceId) => providers.deleteProvider(actorId, id, traceId),
    discoverModels: (body, signal) => providers.discoverModels(body, signal),

    listRoutes: () => routing.listRoutes(),
    upsertRoute: (actorId, cap, body, traceId) => routing.upsertRoute(actorId, cap, body, traceId),
    deleteRoute: (actorId, cap, traceId) => routing.deleteRoute(actorId, cap, traceId),
    probeRoute: (body, requestId, signal) => routing.probeRoute(body, requestId, signal),

    listApps: () => apps.listApps(),
    createApp: (actorId, body, traceId) => apps.createApp(actorId, body, traceId),
    updateApp: (actorId, id, patch, traceId) => apps.updateApp(actorId, id, patch, traceId),
    rotateAppToken: (actorId, id, traceId) => apps.rotateAppToken(actorId, id, traceId),
    revokeApp: (actorId, id, traceId) => apps.revokeApp(actorId, id, traceId),
    authenticateApp: (authorization) => apps.authenticateApp(authorization),

    getCapabilities: (app) => relay.getCapabilities(app),
    relayModels: (app, requestId, signal) => relay.relayModels(app, requestId, signal),
    relayPost: (app, path, body, requestId, signal) =>
      relay.relayPost(app, path, body, requestId, signal),

    getUsage: (query) => usage.getUsage(query),
    listUsageRecords: (query) => usage.listUsageRecords(query),
    runSweep: () => usage.runSweep(),

    health: () => prober.health(),
    runRound: () => prober.runRound(),
  };
}
