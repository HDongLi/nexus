import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { drExtensionErrorCodes } from "./codes.ts";
import {
  getDrRunRoute,
  getDrStatusRoute,
  getExtensionCapabilitiesRoute,
  getUptimeStatusRoute,
  listDrRunsRoute,
  startDrRunRoute,
} from "./routes.ts";
import { createDrRunner } from "./runner.ts";
import type { ExtensionCapabilitiesShape } from "./schemas.ts";
import { createDrExtensionService, type DrExtensionService } from "./service.ts";
import {
  createDrExtensionContext,
  drSentences,
  resolveDrExtensionDeps,
  type DrExtensionDeps,
} from "./shared.ts";
import { createUptimeCache } from "./uptime-cache.ts";

/**
 * 异地容灾与外部存活监控定制扩展唯一出口（铁律 3；设计 P6 §1.4）。
 * 别的模块和应用只准 import 本文件；路由按能力分组交给组合根按需挂载。
 */

export interface DrExtensionModule {
  capabilities: ExtensionCapabilitiesShape;
  capabilitiesBindings: readonly AnyRouteBinding[];
  drBindings: readonly AnyRouteBinding[];
  uptimeBindings: readonly AnyRouteBinding[];
  service: DrExtensionService;
}

const actorIdOf = (c: Context<AppEnv>): string => requireUser(c).id;
const traceIdOf = (c: Context<AppEnv>): string => c.get("requestId");

export function createDrExtensionModule(deps: DrExtensionDeps): DrExtensionModule {
  const resolved = resolveDrExtensionDeps(deps);
  const ctx = createDrExtensionContext(resolved);

  const objectStore = resolved.objectStore;
  const uptimeMonitor = resolved.uptimeMonitor;
  const capabilities: ExtensionCapabilitiesShape = {
    dr: {
      enabled: objectStore !== undefined,
      provider: objectStore?.target.provider ?? null,
    },
    uptime: {
      enabled: uptimeMonitor !== undefined,
      provider: uptimeMonitor?.provider ?? null,
    },
  };

  if (
    objectStore !== undefined &&
    (resolved.stagingRoot === undefined || resolved.stagingRoot === "")
  ) {
    throw new Error("启用异地容灾扩展时必须提供有效的 stagingRoot");
  }

  const runner =
    objectStore !== undefined && resolved.stagingRoot !== undefined
      ? createDrRunner(ctx, objectStore, resolved.stagingRoot)
      : undefined;

  const uptimeCache =
    uptimeMonitor !== undefined
      ? createUptimeCache({
          adapter: uptimeMonitor,
          cacheTtlMs: resolved.tuning.uptimeCacheTtlMs,
          staleTtlMs: resolved.tuning.uptimeStaleTtlMs,
          refreshCooldownMs: resolved.tuning.uptimeRefreshCooldownMs,
          now: resolved.now,
        })
      : undefined;

  const service = createDrExtensionService(ctx, {
    capabilities,
    objectStore,
    runner,
    stagingRoot: resolved.stagingRoot,
    uptimeCache,
  });

  const capabilitiesBindings: readonly AnyRouteBinding[] = [
    bind(getExtensionCapabilitiesRoute, async (c) => c.json(service.capabilities(), 200)),
  ];

  const drBindings: readonly AnyRouteBinding[] =
    objectStore === undefined
      ? []
      : [
          bind(getDrStatusRoute, async (c) => c.json(await service.status(), 200)),
          bind(listDrRunsRoute, async (c) =>
            c.json(await service.listRuns(c.req.valid("query")), 200),
          ),
          bind(getDrRunRoute, async (c) => {
            const detail = await service.getRun(c.req.valid("param").runId);
            return detail === undefined
              ? fail(c, 404, "not_found", drSentences.runNotFound)
              : c.json(detail, 200);
          }),
          bind(startDrRunRoute, async (c) => {
            const body = c.req.valid("json") ?? {};
            const result = await service.startRun(actorIdOf(c), body, traceIdOf(c));
            if (result.kind === "not_found") {
              return fail(c, 404, "not_found", result.message);
            }
            if (result.kind === "already_running") {
              return fail(
                c,
                409,
                drExtensionErrorCodes.alreadyRunning,
                drSentences.alreadyRunning,
                {
                  runningRunId: result.runningRunId,
                },
              );
            }
            if (result.kind === "no_artifacts") {
              return fail(c, 409, drExtensionErrorCodes.noArtifacts, drSentences.noArtifacts);
            }
            return c.json({ run: result.run }, 202);
          }),
        ];

  const uptimeBindings: readonly AnyRouteBinding[] =
    uptimeMonitor === undefined
      ? []
      : [
          bind(getUptimeStatusRoute, async (c) => {
            const query = c.req.valid("query");
            return c.json(await service.uptimeStatus(query.refresh === "true"), 200);
          }),
        ];

  return {
    capabilities,
    capabilitiesBindings,
    drBindings,
    uptimeBindings,
    service,
  };
}

// ---- 出口：组合根、契约管线与测试用 ----

export { drExtensionContract } from "./routes.ts";
export { drExtensionErrorCodes, type DrExtensionErrorCode } from "./codes.ts";
export { drItems, drRuns } from "./schema.ts";
export { createDrExtensionRepo } from "./repo.ts";
export type {
  DrExtensionRepo,
  DrItemRow,
  DrProgressPatch,
  DrRunRow,
  NewDrItem,
  NewDrRun,
  SettleDrRunPatch,
  TargetStatusTimes,
  UploadedArtifactPair,
} from "./repo.ts";
export type { DrExtensionService, StartDrRunResult } from "./service.ts";
export {
  DEFAULT_DR_TUNING,
  classifyDrRunStatus,
  drSentences,
  filterEligibleArtifacts,
  formatDrRunSummary,
  isDrStale,
} from "./shared.ts";
export type { DrExtensionDeps, DrLog, DrTuning, EligibleDrArtifact } from "./shared.ts";
export { cleanStagingRoot, ensureStagingRoot, hashFile } from "./staging.ts";
export {
  ObjectStoreError,
  artifactObjectKey,
  isSafeObjectKey,
  latestPointerObjectKey,
  runManifestObjectKey,
  targetFingerprintOf,
} from "./object-store.ts";
export type {
  ObjectStoreAdapter,
  ObjectStoreErrorKind,
  ObjectStoreTarget,
  RemoteHeadResult,
  UploadFileInput,
} from "./object-store.ts";
export {
  buildCompleteMultipartXml,
  extractXmlTag,
  rfc3986Encode,
  signCosRequest,
  verifyCosAuthorization,
} from "./cos-signer.ts";
export type { CosSignInput, CosSignResult, MultipartCompletedPart } from "./cos-signer.ts";
export { createCosAdapter } from "./cos-adapter.ts";
export type { CosAdapterOptions, CosStorageClass } from "./cos-adapter.ts";
export {
  UptimeMonitorError,
  mapKumaStatus,
  normalizeMonitorTimestamp,
  sanitizeMonitorText,
  summarizeMonitors,
} from "./uptime-monitor.ts";
export type {
  UptimeMonitorAdapter,
  UptimeMonitorErrorKind,
  UptimeSnapshot,
} from "./uptime-monitor.ts";
export { createKumaClient, parseKumaPayload } from "./kuma-client.ts";
export type { KumaClientLog, KumaClientOptions } from "./kuma-client.ts";
export { createUptimeCache } from "./uptime-cache.ts";
export type { UptimeCache, UptimeCacheOptions } from "./uptime-cache.ts";
export {
  DR_EVENT_TYPES,
  DR_EXTENSION_EVENT_SOURCE,
  DR_RUN_FAILED,
  DR_RUN_INTERRUPTED,
  DR_RUN_PARTIAL,
  DR_RUN_STARTED,
  DR_RUN_SUCCEEDED,
  drPayloadSchemas,
  drRunFailedPayload,
  drRunInterruptedPayload,
  drRunPartialPayload,
  drRunStartedPayload,
  drRunSucceededPayload,
  parseEventPayload,
} from "./events.ts";
export type { DrEventType } from "./events.ts";
export {
  DR_LIMITS,
  capabilityEntrySchema,
  drAlreadyRunningBodySchema,
  drConflictBodySchema,
  drItemSchema,
  drItemStatusSchema,
  drItemTargetKindSchema,
  drNoArtifactsBodySchema,
  drRunDetailSchema,
  drRunListSchema,
  drRunParamsSchema,
  drRunSchema,
  drRunStatusSchema,
  drStatusSchema,
  drTargetSummarySchema,
  extensionCapabilitiesSchema,
  listDrRunsQuerySchema,
  startDrRunRequestSchema,
  startDrRunResponseSchema,
  uptimeMonitorItemSchema,
  uptimeMonitorStateSchema,
  uptimeStatusQuerySchema,
  uptimeStatusSchema,
  uptimeSummarySchema,
} from "./schemas.ts";
export type {
  CapabilityEntryShape,
  DrItemShape,
  DrItemStatus,
  DrItemTargetKind,
  DrRunDetailShape,
  DrRunListShape,
  DrRunShape,
  DrRunStatus,
  DrStatusShape,
  DrTargetSummaryShape,
  ExtensionCapabilitiesShape,
  ListDrRunsQuery,
  StartDrRunRequest,
  StartDrRunResponseShape,
  UptimeMonitorItemShape,
  UptimeMonitorState,
  UptimeStatusQuery,
  UptimeStatusShape,
  UptimeSummaryShape,
} from "./schemas.ts";
export { createFakeObjectStore, startFakeCosServer } from "./testing/fake-object-store.ts";
export type {
  FakeCosRequest,
  FakeCosServer,
  FakeCosServerOptions,
  FakeObjectStore,
  FakeStoredObject,
} from "./testing/fake-object-store.ts";
export { createFakeUptimeMonitor, startFakeKumaServer } from "./testing/fake-uptime.ts";
export type {
  FakeKumaServer,
  FakeKumaServerOptions,
  FakeUptimeMonitor,
} from "./testing/fake-uptime.ts";
