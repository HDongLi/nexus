import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Caller } from "@nexus/projects";
import { createArchiveExtractor } from "@nexus/sessions";
import { createRealTimers } from "@nexus/timers";
import type { Context } from "hono";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { previewRelayErrorCodes, previewRelayErrorMessages } from "./codes.ts";
import { createPreviewHttpProxy, type PreviewHttpProxy } from "./http-proxy.ts";
import { createDefaultHealthProbe } from "./pipeline.ts";
import { createPortPool } from "./ports.ts";
import { createDefaultPreviewLauncher } from "./process.ts";
import { createPreviewRelayRepo } from "./repo.ts";
import {
  checkProjectPreviewVersionRoute,
  getProjectPreviewRoute,
  listPreviewsRoute,
  readProjectPreviewLogRoute,
  restartProjectPreviewRoute,
  startProjectPreviewRoute,
  stopProjectPreviewRoute,
} from "./routes.ts";
import {
  createPreviewRelayService,
  type PreviewRelayService,
  type StartPreviewResult,
} from "./service.ts";
import {
  createPreviewRelayContext,
  DEFAULT_TUNING,
  type PreviewRelayDeps,
  type ResolvedPreviewRelayDeps,
} from "./shared.ts";
import { createPreviewSupervisor } from "./supervisor.ts";
import { createPreviewWsProxy, type PreviewWsUpgradeHandler } from "./ws-proxy.ts";

/**
 * 服务端预览中继模块唯一出口（任务书 §5.3、设计 D2，2026-12-07）。
 * 外部模块与应用只准 import 本文件；所有路由处理函数只做解析入参、调用用例与翻译结果。
 */

const NOT_FOUND_MESSAGE = "没有这个工程";

export interface PreviewRelayModule {
  bindings: readonly AnyRouteBinding[];
  service: PreviewRelayService;
  /** `/preview` 与 `/preview/*` 流式 HTTP/SSE 反代处理器（独立挂载，不进 OpenAPI）。 */
  httpProxy: PreviewHttpProxy;
  /** `http.Server` 的 `upgrade` 事件处理器，提供同源防 CSWSH WebSocket 双向隧道。 */
  wsUpgradeHandler: PreviewWsUpgradeHandler;
}

/** 集成与端到端测试用回环 HTTP+WS 桩脚本绝对路径（供 node 直接运行，外部不伸入模块内部）。 */
export const FAKE_PREVIEW_APP_SCRIPT = fileURLToPath(
  new URL("./testing/fake-preview-app.ts", import.meta.url),
);

function replyLaunchError(
  c: Context<AppEnv>,
  result: Exclude<StartPreviewResult, { kind: "started" } | { kind: "already_running" }>,
): Response {
  switch (result.kind) {
    case "not_found":
      return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
    case "sandbox_closed":
      return fail(
        c,
        409,
        previewRelayErrorCodes.sandboxClosed,
        previewRelayErrorMessages.preview_relay_sandbox_closed,
      );
    case "in_flight":
      return fail(c, 409, previewRelayErrorCodes.inFlight, result.message);
    case "capacity_reached":
      return fail(
        c,
        409,
        previewRelayErrorCodes.capacityReached,
        previewRelayErrorMessages.preview_relay_capacity_reached,
      );
    case "port_exhausted":
      return fail(
        c,
        503,
        previewRelayErrorCodes.portExhausted,
        previewRelayErrorMessages.preview_relay_port_exhausted,
      );
    case "declaration_missing":
      return fail(
        c,
        422,
        previewRelayErrorCodes.declarationMissing,
        previewRelayErrorMessages.preview_relay_declaration_missing,
      );
    case "declaration_invalid":
      return fail(
        c,
        422,
        previewRelayErrorCodes.declarationInvalid,
        previewRelayErrorMessages.preview_relay_declaration_invalid,
      );
  }
}

export function createPreviewRelayModule(input: PreviewRelayDeps): PreviewRelayModule {
  const tuning = { ...DEFAULT_TUNING, ...input.tuning };
  const resolved: ResolvedPreviewRelayDeps = {
    db: input.db,
    eventLog: input.eventLog,
    previewRoot: input.previewRoot,
    projectsRoot: input.projectsRoot,
    dataDir: input.dataDir,
    git: input.git,
    repoPathOf: input.repoPathOf,
    projects: input.projects,
    sandboxSnapshot: input.sandboxSnapshot,
    authenticateSession: input.authenticateSession,
    sessionCookieName: input.sessionCookieName,
    originAllowed: input.originAllowed,
    publicOrigin: input.publicOrigin,
    timers: input.timers ?? createRealTimers(),
    repo: input.repo ?? createPreviewRelayRepo(),
    portPool:
      input.portPool ?? createPortPool({ portMin: tuning.portMin, portMax: tuning.portMax }),
    launcher: input.launcher ?? createDefaultPreviewLauncher(),
    healthProbe: input.healthProbe ?? createDefaultHealthProbe(),
    extractWorkspace:
      input.extractWorkspace ??
      createArchiveExtractor({ git: input.git, scratchDir: join(input.previewRoot, ".tmp") }),
    tuning,
    log: input.log ?? { warn: () => undefined, error: () => undefined },
    now: input.now ?? ((): Date => new Date()),
  };

  const ctx = createPreviewRelayContext(resolved);
  const supervisor = createPreviewSupervisor(ctx);
  const service = createPreviewRelayService(ctx, supervisor);
  const httpProxy = createPreviewHttpProxy(ctx, supervisor);
  const wsUpgradeHandler = createPreviewWsProxy(ctx, supervisor);

  const callerOf = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);

  return {
    service,
    httpProxy,
    wsUpgradeHandler,
    bindings: [
      bind(listPreviewsRoute, async (c) => {
        const previews = await service.list(callerOf(c));
        return c.json({ previews }, 200);
      }),
      bind(getProjectPreviewRoute, async (c) => {
        const preview = await service.get(callerOf(c), c.req.valid("param").projectId);
        if (preview === undefined) return notFound(c);
        return c.json({ preview }, 200);
      }),
      bind(startProjectPreviewRoute, async (c) => {
        const result = await service.start(
          callerOf(c),
          c.req.valid("param").projectId,
          c.req.valid("json"),
          c.get("requestId"),
        );
        if (result.kind === "started") return c.json({ preview: result.preview }, 202);
        if (result.kind === "already_running") return c.json({ preview: result.preview }, 200);
        return replyLaunchError(c, result);
      }),
      bind(stopProjectPreviewRoute, async (c) => {
        const result = await service.stop(
          callerOf(c),
          c.req.valid("param").projectId,
          c.get("requestId"),
        );
        if (result.kind === "ok") return c.json({ preview: result.preview }, 200);
        if (result.kind === "in_flight") {
          return fail(
            c,
            409,
            previewRelayErrorCodes.inFlight,
            previewRelayErrorMessages.preview_relay_in_flight,
          );
        }
        return notFound(c);
      }),
      bind(restartProjectPreviewRoute, async (c) => {
        const result = await service.restart(
          callerOf(c),
          c.req.valid("param").projectId,
          c.req.valid("json"),
          c.get("requestId"),
        );
        if (result.kind === "started") return c.json({ preview: result.preview }, 202);
        if (result.kind === "already_running") return c.json({ preview: result.preview }, 202);
        return replyLaunchError(c, result);
      }),
      bind(checkProjectPreviewVersionRoute, async (c) => {
        const result = await service.versionCheck(callerOf(c), c.req.valid("param").projectId);
        if (result.kind === "not_found") return notFound(c);
        return c.json({ preview: result.preview, version: result.version }, 200);
      }),
      bind(readProjectPreviewLogRoute, async (c) => {
        const log = await service.readLog(
          callerOf(c),
          c.req.valid("param").projectId,
          c.req.valid("query").tailBytes,
        );
        if (log === undefined) return notFound(c);
        return c.json({ log }, 200);
      }),
    ],
  };
}

export { previewRelayContract } from "./routes.ts";
export { previewRelayErrorCodes, previewRelayErrorMessages } from "./codes.ts";
export type { PreviewRelayErrorCode } from "./codes.ts";
export { previewInstances } from "./schema.ts";
export { createPreviewRelayRepo } from "./repo.ts";
export type { NewPreviewInstance, PreviewInstanceRecord, PreviewRelayRepo } from "./repo.ts";
export {
  INSTANCE_FAILED,
  INSTANCE_STARTED,
  INSTANCE_STARTING,
  INSTANCE_STOPPED,
  PREVIEW_RELAY_SOURCE,
  instanceFailedPayload,
  instanceStartedPayload,
  instanceStartingPayload,
  instanceStoppedPayload,
  parseEventPayload,
  previewRelayEventPayloads,
} from "./events.ts";
export type {
  ActiveStopReason,
  InstanceFailedPayload,
  InstanceStartedPayload,
  InstanceStartingPayload,
  InstanceStoppedPayload,
  PreviewRelayEventType,
} from "./events.ts";
export {
  PREVIEW_LOG_DEFAULT_BYTES,
  PREVIEW_LOG_MAX_BYTES,
  previewInstanceSchema,
  previewLogQuery,
  previewLogTailSchema,
  previewPhaseSchema,
  previewStartRequest,
  previewStatusSchema,
  previewStopReasonSchema,
  previewTargetKindSchema,
  previewVersionCheckSchema,
} from "./schemas.ts";
export type {
  PreviewInstanceView,
  PreviewLogTailView,
  PreviewPhase,
  PreviewStatus,
  PreviewStopReason,
  PreviewTargetKind,
  PreviewVersionCheckView,
} from "./schemas.ts";
export { createPortPool, probeLoopbackPort } from "./ports.ts";
export type { PortPool, PortPoolOptions, PortProbe } from "./ports.ts";
export {
  DEFAULT_HEALTH_PATH,
  DEPLOY_DECLARATION_FILE,
  PREVIEW_DECLARATION_FILE,
  deployFallbackDeclarationSchema,
  previewDeclarationSchema,
  readHeadCommit,
  readPreviewDeclaration,
  validateDeployFallbackDeclaration,
  validatePreviewDeclaration,
} from "./declaration.ts";
export type { PreviewDeclaration, ReadPreviewDeclaration } from "./declaration.ts";
export { buildPreviewEnv, createDefaultPreviewLauncher, redactLogText } from "./process.ts";
export {
  PREVIEW_SLUG_PATTERN,
  buildUpstreamHttpHeaders,
  buildUpstreamWsRequest,
  extractCookieValue,
  parsePreviewProxyTarget,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  sanitizeUpstreamResponseHeaders,
  stripSessionCookie,
} from "./proxy-headers.ts";
export { DEFAULT_TUNING, defaultStoppedInstance, toPreviewInstance } from "./shared.ts";
export type {
  HealthProbe,
  PreviewAuthSession,
  PreviewAuthUser,
  PreviewLaunchedProcess,
  PreviewLauncher,
  PreviewLaunchSpec,
  PreviewOriginAllowed,
  PreviewOriginCheck,
  PreviewProjectItem,
  PreviewProjectsPort,
  PreviewRelayDeps,
  PreviewRelayLog,
  PreviewRelayTuning,
} from "./shared.ts";
export type { PreviewHttpProxy } from "./http-proxy.ts";
export type { PreviewWsUpgradeHandler } from "./ws-proxy.ts";
export type { PreviewRelayService, StartPreviewResult, StopPreviewResult } from "./service.ts";
