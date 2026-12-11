import type { CurrentUser } from "@nexus/contracts";
import { createRealTimers } from "@nexus/timers";
import { createFaceBridgeFeedbackBridge, type ForwardFeedbackM2mResult } from "./feedback-sync.ts";
import {
  createFaceBridgeGatewayBridge,
  type ApplyAiGatewayRouteM2mResult,
  type DispatchAiGatewayRouteResult,
} from "./gateway-sync.ts";
import { createFaceBridgeOutboxRunner } from "./outbox.ts";
import { createFaceBridgeRepo } from "./repo.ts";
import { createFaceBridgeGatewayRepo } from "./repo-gateway.ts";
import type {
  ApplyBridgeAiGatewayRouteM2mInput,
  BridgeGatewayNodeSnapshotView,
  SyncBridgeAiGatewayTelemetryM2mInput,
} from "./routes-gateway.ts";
import type {
  BridgeStatusView,
  ForwardBridgeFeedbackM2mInput,
  IssueBridgeTicketM2mInput,
  RosterItemM2m,
  WritebackBridgeFeedbackM2mInput,
} from "./schemas.ts";
import {
  DEFAULT_FACE_BRIDGE_TUNING,
  type FaceBridgeDeps,
  type FaceBridgeLog,
  type FaceBridgePeerConfig,
  type FaceBridgeTuning,
} from "./shared.ts";
import type { BridgeFeedbackType } from "./shared-types.ts";
import {
  exchangeSsoTicketOnDev,
  issueTicketM2mOnDev,
  requestSsoTicketFromProd,
  type ExchangeSsoTicketResult,
  type IssueTicketM2mResult,
  type RequestSsoTicketResult,
} from "./sso.ts";
import { directBridgeTransport } from "./transport.ts";

/** 跨面协同桥服务门面（2026-12-10 T-0117 / T-0121，设计 2B §4..§5 & 设计 3B §4.3；严守 service.ts ≤ 300 行红线）。 */

export type { ForwardFeedbackM2mResult };

export interface FaceBridgeService {
  readonly tuning: FaceBridgeTuning;
  status(): BridgeStatusView;
  resolvePeerSecret(nodeId: string): string | undefined;
  tryRecordNonce(nodeId: string, nonce: string, expiresAt: Date): Promise<boolean>;
  requestSsoTicket(input: {
    caller: CurrentUser;
    nextPath?: string | undefined;
    traceId?: string | undefined;
  }): Promise<RequestSsoTicketResult>;
  exchangeSsoTicket(input: {
    rawTicket: string;
    ip: string;
    traceId?: string | undefined;
  }): Promise<ExchangeSsoTicketResult>;
  listSyncedUsers(): Promise<
    Array<{ userId: string; username: string; sourceNode: string; syncedAt: string }>
  >;
  syncRosterM2m(input: {
    headerNodeId: string;
    users: readonly RosterItemM2m[];
    traceId?: string | undefined;
  }): Promise<
    | { kind: "ok"; synced: number; skippedLocal: number; skippedPeerConflict: number }
    | { kind: "node_mismatch" }
  >;
  issueTicketM2m(input: {
    headerNodeId: string;
    body: IssueBridgeTicketM2mInput;
    traceId?: string | undefined;
  }): Promise<IssueTicketM2mResult>;
  forwardFeedbackM2m(input: {
    headerNodeId: string;
    body: ForwardBridgeFeedbackM2mInput;
    traceId?: string | undefined;
  }): Promise<ForwardFeedbackM2mResult>;
  writebackFeedbackM2m(input: {
    headerNodeId: string;
    body: WritebackBridgeFeedbackM2mInput;
  }): Promise<{ kind: "ok"; updated: boolean } | { kind: "node_mismatch" }>;
  enqueueRosterBatch(
    items: readonly { username: string; displayName: string; status: "active" | "disabled" }[],
  ): Promise<void>;
  enqueueFeedbackSubmit(input: {
    remoteFeedbackId: string;
    remoteProjectId: string;
    projectSlug: string;
    type: BridgeFeedbackType;
    text: string;
    authorUsername: string;
    authorDisplayName: string;
    createdAt: string;
  }): Promise<void>;
  enqueueFeedbackReply(input: {
    remoteFeedbackId: string;
    remotePostId: string;
    authorUsername: string;
    authorDisplayName: string;
    text: string;
    at: string;
  }): Promise<void>;
  enqueueFeedbackWriteback(devFeedbackId: string): Promise<void>;
  enqueueAiGatewayTelemetry(): Promise<void>;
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
  flushOutbox(): Promise<void>;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

const silentLog: FaceBridgeLog = { warn: () => undefined, error: () => undefined };

export function createFaceBridgeService(deps: FaceBridgeDeps): FaceBridgeService {
  const repo = deps.repo ?? createFaceBridgeRepo();
  const gatewayRepo = deps.gatewayRepo ?? createFaceBridgeGatewayRepo();
  const transport = deps.transport ?? directBridgeTransport;
  const timers = deps.timers ?? createRealTimers();
  const now = deps.now ?? ((): Date => new Date());
  const log = deps.log ?? silentLog;
  const tuning: FaceBridgeTuning = { ...DEFAULT_FACE_BRIDGE_TUNING, ...deps.tuning };

  const peersMap = new Map<string, FaceBridgePeerConfig>();
  if (deps.config.mode === "dev") {
    for (const peer of deps.config.peers) peersMap.set(peer.nodeId, peer);
  }

  const outbox = createFaceBridgeOutboxRunner({
    db: deps.db,
    repo,
    config: deps.config,
    transport,
    timers,
    now,
    log,
    tuning,
    eventLog: deps.eventLog,
  });

  const feedbackSync = createFaceBridgeFeedbackBridge(deps, outbox);
  const gatewaySync = createFaceBridgeGatewayBridge({
    db: deps.db,
    config: deps.config,
    peersMap,
    gatewayRepo,
    outbox,
    transport,
    aiGateway: deps.aiGateway,
    includeLocalGateway: deps.includeLocalGateway,
    eventLog: deps.eventLog,
    now,
    log,
    tuning,
  });

  const enqueueRosterBatch: FaceBridgeService["enqueueRosterBatch"] = async (items) => {
    if (deps.config.mode !== "prod") return;
    const sourceNode = deps.config.nodeId;
    for (const item of items) {
      await outbox.enqueue({
        targetNode: "dev",
        kind: "roster_sync",
        dedupeKey: `roster:${item.username.toLowerCase()}`,
        payload: { ...item, sourceNode },
      });
    }
  };

  return {
    tuning,
    status(): BridgeStatusView {
      if (deps.config.mode === "prod") {
        return {
          mode: "prod",
          nodeId: deps.config.nodeId,
          targetDevOrigin: deps.config.devPublicOrigin,
          peerNodes: [],
        };
      }
      if (deps.config.mode === "dev") {
        return {
          mode: "dev",
          nodeId: null,
          targetDevOrigin: null,
          peerNodes: deps.config.peers.map((peer) => peer.nodeId),
        };
      }
      return { mode: "disabled", nodeId: null, targetDevOrigin: null, peerNodes: [] };
    },
    resolvePeerSecret(nodeId) {
      if (deps.config.mode === "prod")
        return nodeId === "dev" ? deps.config.sharedSecret : undefined;
      if (deps.config.mode === "dev") return peersMap.get(nodeId)?.sharedSecret;
      return undefined;
    },
    tryRecordNonce: (nodeId, nonce, expiresAt) =>
      repo.tryInsertNonce(deps.db, nodeId, nonce, expiresAt),
    requestSsoTicket: (input) =>
      requestSsoTicketFromProd(
        { config: deps.config, identity: deps.identity, transport, now, log, tuning },
        input,
      ),
    exchangeSsoTicket: (input) =>
      exchangeSsoTicketOnDev({ db: deps.db, repo, identity: deps.identity, now }, input),
    listSyncedUsers: () => deps.identity.listSyncedUsers(),
    syncRosterM2m: (input) => deps.identity.syncRosterBatch(input),
    issueTicketM2m: (input) =>
      issueTicketM2mOnDev(
        {
          db: deps.db,
          repo,
          identity: deps.identity,
          ticketTtlSeconds: deps.config.mode === "dev" ? deps.config.ticketTtlSeconds : 60,
          now,
          tuning,
        },
        input,
      ),
    forwardFeedbackM2m: (input) => feedbackSync.forwardFeedbackM2m(input),
    writebackFeedbackM2m: (input) => feedbackSync.writebackFeedbackM2m(input),
    enqueueRosterBatch,
    enqueueFeedbackSubmit: (input) => feedbackSync.enqueueFeedbackSubmit(input),
    enqueueFeedbackReply: (input) => feedbackSync.enqueueFeedbackReply(input),
    enqueueFeedbackWriteback: (devFeedbackId) =>
      feedbackSync.enqueueFeedbackWriteback(devFeedbackId),
    enqueueAiGatewayTelemetry: () => gatewaySync.enqueueAiGatewayTelemetry(),
    syncAiGatewayTelemetryM2m: (input) => gatewaySync.syncAiGatewayTelemetryM2m(input),
    applyAiGatewayRouteM2m: (input) => gatewaySync.applyAiGatewayRouteM2m(input),
    listAiGatewayNodes: () => gatewaySync.listAiGatewayNodes(),
    dispatchAiGatewayRoute: (targetNode, input) =>
      gatewaySync.dispatchAiGatewayRoute(targetNode, input),
    async flushOutbox() {
      await gatewaySync.catchUpProdEvents();
      await outbox.flush();
    },
    async start() {
      if (deps.config.mode === "prod") {
        await enqueueRosterBatch(await deps.identity.listLocalRoster());
        await gatewaySync.startProdWatcher();
      }
      outbox.start();
    },
    async shutdown() {
      await gatewaySync.stopProdWatcher();
      await outbox.shutdown();
    },
  };
}
