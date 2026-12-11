import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context, MiddlewareHandler } from "hono";
import { faceBridgeErrorCodes } from "./codes.ts";
import { createFaceBridgeM2mGuard } from "./guard.ts";
import {
  applyBridgeAiGatewayRouteM2mRoute,
  createBridgeSsoTicketRoute,
  exchangeBridgeSsoTicketRoute,
  forwardBridgeFeedbackM2mRoute,
  getBridgeStatusRoute,
  issueBridgeTicketM2mRoute,
  listBridgeAiGatewayNodesRoute,
  listBridgeSyncedUsersRoute,
  syncBridgeAiGatewayTelemetryM2mRoute,
  syncBridgeRosterM2mRoute,
  writebackBridgeFeedbackM2mRoute,
} from "./routes.ts";
import { createFaceBridgeService, type FaceBridgeService } from "./service.ts";
import type { FaceBridgeDeps } from "./shared.ts";

/**
 * 跨面协同桥模块唯一对外出口（铁律 3；2026-12-10 T-0117，设计 2B §1.2、§3.2、§5.1）。
 */

export interface FaceBridgeModule {
  bindings: readonly AnyRouteBinding[];
  m2mGuard: MiddlewareHandler<AppEnv>;
  service: FaceBridgeService;
}

export function createFaceBridgeModule(deps: FaceBridgeDeps): FaceBridgeModule {
  const service = createFaceBridgeService(deps);
  const now = deps.now ?? ((): Date => new Date());
  const { m2mGuard, requirePeerNode } = createFaceBridgeM2mGuard({ service, now });
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");

  const bindings: readonly AnyRouteBinding[] = [
    bind(getBridgeStatusRoute, async (c) => c.json(service.status(), 200)),

    bind(createBridgeSsoTicketRoute, async (c) => {
      c.header("Referrer-Policy", "no-referrer");
      const rawBody = c.req.valid("json") as { nextPath?: string } | undefined;
      const result = await service.requestSsoTicket({
        caller: requireUser(c),
        nextPath: rawBody?.nextPath,
        traceId: traceId(c),
      });
      if (result.kind === "ok") {
        return c.json(
          { redirectUrl: result.redirectUrl, expiresInSeconds: result.expiresInSeconds },
          201,
        );
      }
      if (result.kind === "not_configured") {
        return fail(
          c,
          409,
          faceBridgeErrorCodes.notConfigured,
          "当前节点未配置跨面协同桥，无法发起免密跳转",
        );
      }
      if (result.kind === "account_conflict") {
        return fail(c, 403, faceBridgeErrorCodes.accountConflict, result.message);
      }
      if (result.kind === "user_disabled") {
        return fail(c, 403, faceBridgeErrorCodes.userDisabled, result.message);
      }
      if (result.kind === "tickets_busy") {
        return fail(c, 429, faceBridgeErrorCodes.ticketsBusy, result.message);
      }
      return fail(c, 502, faceBridgeErrorCodes.peerUnreachable, "研发中枢当前不可达，请稍后再试");
    }),

    bind(exchangeBridgeSsoTicketRoute, async (c) => {
      c.header("Referrer-Policy", "no-referrer");
      const result = await service.exchangeSsoTicket({
        rawTicket: c.req.valid("json").ticket,
        ip: deps.clientIp(c),
        traceId: traceId(c),
      });
      if (result.kind !== "ok") {
        return fail(
          c,
          401,
          faceBridgeErrorCodes.ticketInvalid,
          "单点换票已过期、已被使用或无效，请返回生产面重新跳转",
        );
      }
      deps.setSessionCookie(c, result.token);
      return c.json({ user: result.user, nextPath: result.nextPath }, 200);
    }),

    bind(listBridgeSyncedUsersRoute, async (c) =>
      c.json({ users: await service.listSyncedUsers() }, 200),
    ),

    bind(syncBridgeRosterM2mRoute, async (c) => {
      const result = await service.syncRosterM2m({
        headerNodeId: requirePeerNode(c),
        users: c.req.valid("json").users,
        traceId: traceId(c),
      });
      if (result.kind === "node_mismatch") {
        return fail(
          c,
          403,
          faceBridgeErrorCodes.nodeMismatch,
          "名单载荷中的 sourceNode 与签名请求节点不一致",
        );
      }
      return c.json(
        {
          synced: result.synced,
          skippedLocal: result.skippedLocal,
          skippedPeerConflict: result.skippedPeerConflict,
        },
        200,
      );
    }),

    bind(issueBridgeTicketM2mRoute, async (c) => {
      const result = await service.issueTicketM2m({
        headerNodeId: requirePeerNode(c),
        body: c.req.valid("json"),
        traceId: traceId(c),
      });
      if (result.kind === "ok") {
        return c.json({ ticket: result.ticket, expiresAt: result.expiresAt }, 201);
      }
      if (result.kind === "node_mismatch") {
        return fail(
          c,
          403,
          faceBridgeErrorCodes.nodeMismatch,
          "签票请求中的 sourceNode 与签名请求节点不一致",
        );
      }
      if (result.kind === "account_conflict") {
        return fail(
          c,
          403,
          faceBridgeErrorCodes.accountConflict,
          "目标账号属于研发中枢本机原生账号或另一生产节点，拒绝签发跨面单点票据",
        );
      }
      if (result.kind === "user_disabled") {
        return fail(
          c,
          403,
          faceBridgeErrorCodes.userDisabled,
          "目标账号在研发中枢已停用，拒绝签发跨面单点票据",
        );
      }
      return fail(
        c,
        429,
        faceBridgeErrorCodes.ticketsBusy,
        "研发中枢在途单点票据已达上限，请稍后再试",
      );
    }),

    bind(forwardBridgeFeedbackM2mRoute, async (c) => {
      const result = await service.forwardFeedbackM2m({
        headerNodeId: requirePeerNode(c),
        body: c.req.valid("json"),
        traceId: traceId(c),
      });
      if (result.kind === "not_found") {
        return fail(c, 404, "not_found", "对应的源跨面意见尚未同步至研发中枢");
      }
      return c.json(
        { devFeedbackId: result.devFeedbackId, deduplicated: result.deduplicated },
        200,
      );
    }),

    bind(writebackBridgeFeedbackM2mRoute, async (c) => {
      const result = await service.writebackFeedbackM2m({
        headerNodeId: requirePeerNode(c),
        body: c.req.valid("json"),
      });
      if (result.kind === "node_mismatch") {
        return fail(c, 403, faceBridgeErrorCodes.nodeMismatch, "仅允许研发中枢回写跨面意见结论");
      }
      return c.json({ updated: result.updated }, 200);
    }),

    bind(listBridgeAiGatewayNodesRoute, async (c) =>
      c.json({ nodes: await service.listAiGatewayNodes() }, 200),
    ),

    bind(syncBridgeAiGatewayTelemetryM2mRoute, async (c) => {
      const result = await service.syncAiGatewayTelemetryM2m({
        headerNodeId: requirePeerNode(c),
        body: c.req.valid("json"),
        traceId: traceId(c),
      });
      if (result.kind === "node_mismatch") {
        return fail(
          c,
          403,
          faceBridgeErrorCodes.nodeMismatch,
          "网关遥测载荷中的 sourceNode 与签名请求节点不一致",
        );
      }
      return c.json({ synced: true as const }, 200);
    }),

    bind(applyBridgeAiGatewayRouteM2mRoute, async (c) => {
      const result = await service.applyAiGatewayRouteM2m({
        headerNodeId: requirePeerNode(c),
        body: c.req.valid("json"),
        traceId: traceId(c),
      });
      if (result.kind === "node_mismatch") {
        return fail(
          c,
          403,
          faceBridgeErrorCodes.nodeMismatch,
          "仅允许研发中枢签名下发模型路由表变更",
        );
      }
      if (result.kind === "not_configured") {
        return fail(c, 422, faceBridgeErrorCodes.notConfigured, "当前节点未接入 AI 网关实例");
      }
      if (result.kind === "invalid") {
        return fail(c, result.status, result.code, result.message);
      }
      return c.json({ applied: true as const, nodeId: result.nodeId, route: result.route }, 200);
    }),
  ];

  return { bindings, m2mGuard, service };
}

export { faceBridgeContract } from "./routes.ts";
export {
  BRIDGE_GATEWAY_HEALTH_CHANGED,
  BRIDGE_GATEWAY_SYNCED,
  toBridgeRouteParams,
  toNativeRouteParams,
} from "./gateway-sync.ts";
export type { ApplyAiGatewayRouteM2mResult, DispatchAiGatewayRouteResult } from "./gateway-sync.ts";
export { createFaceBridgeGatewayRepo } from "./repo-gateway.ts";
export type { FaceBridgeGatewayRepo } from "./repo-gateway.ts";
export type {
  ApplyBridgeAiGatewayRouteM2mInput,
  BridgeGatewayNodeSnapshotView,
  BridgeGatewayOverallHealth,
  BridgeGatewayProviderItem,
  BridgeGatewayRouteItem,
  BridgeGatewayRouteParams,
  SyncBridgeAiGatewayTelemetryM2mInput,
} from "./routes-gateway.ts";
export { faceBridgeErrorCodes } from "./codes.ts";
export type { FaceBridgeErrorCode } from "./codes.ts";
export {
  BRIDGE_CLOCK_SKEW_SECONDS,
  BRIDGE_HEADERS,
  canonicalBridgeString,
  computeBridgeHmacHex,
  generateBridgeNonce,
  precheckBridgeHeaders,
  sha256Hex,
  signBridgeRequest,
  verifyBridgeBodySignature,
} from "./hmac.ts";
export {
  OUTBOX_BATCH_LIMIT,
  OUTBOX_FAILED_EVENT,
  OUTBOX_MAX_ATTEMPTS,
  computeOutboxBackoffSeconds,
} from "./outbox.ts";
export { createFaceBridgeRepo } from "./repo.ts";
export type { EnqueueOutboxInput, FaceBridgeRepo } from "./repo.ts";
export {
  faceBridgeGatewaySnapshots,
  faceBridgeNonces,
  faceBridgeOutbox,
  faceBridgeTickets,
} from "./schema.ts";
export type {
  GatewaySnapshotRow,
  NewGatewaySnapshotRow,
  NewNonceRow,
  NewOutboxRow,
  NewTicketRow,
  NonceRow,
  OutboxRow,
  TicketRow,
} from "./schema.ts";
export {
  BRIDGE_DEFAULT_NEXT_PATH,
  BRIDGE_NODE_ID_PATTERN,
  BRIDGE_NONCE_PATTERN,
  BRIDGE_SIGNATURE_PATTERN,
  BRIDGE_USERNAME_PATTERN,
  sanitizeBridgeNextPath,
} from "./schemas.ts";
export type {
  BridgeMode,
  BridgeStatusView,
  FeedbackReplyM2mPayload,
  FeedbackSubmitM2mPayload,
  ForwardBridgeFeedbackM2mInput,
  IssueBridgeTicketM2mInput,
  RosterItemM2m,
  WritebackBridgeFeedbackM2mInput,
} from "./schemas.ts";
export { createFaceBridgeService } from "./service.ts";
export type { FaceBridgeService } from "./service.ts";
export { DEFAULT_FACE_BRIDGE_TUNING } from "./shared.ts";
export type {
  FaceBridgeAiGatewayPort,
  FaceBridgeDeps,
  FaceBridgeDevConfig,
  FaceBridgeDisabledConfig,
  FaceBridgeFeedbackPort,
  FaceBridgeIdentityPort,
  FaceBridgeLog,
  FaceBridgePeerConfig,
  FaceBridgeProdConfig,
  FaceBridgeRuntimeConfig,
  FaceBridgeTuning,
  LocalGatewayProviderSummary,
  LocalGatewayRouteNativeParams,
  LocalGatewayRouteSummary,
} from "./shared.ts";
export { SSO_TICKET_PREFIX, generateRawSsoTicket } from "./sso.ts";
export {
  BRIDGE_HTTP_TIMEOUT_MS,
  BRIDGE_MAX_BODY_BYTES,
  directBridgeTransport,
  validateBridgePeerUrl,
} from "./transport.ts";
export type {
  BridgeM2mEndpointPath,
  BridgeOutboundReply,
  BridgeOutboundRequest,
  BridgeTransport,
  ValidateBridgeUrlOptions,
} from "./transport.ts";
