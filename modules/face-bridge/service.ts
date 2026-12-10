import type { CurrentUser } from "@nexus/contracts";
import { createRealTimers } from "@nexus/timers";
import { createFaceBridgeOutboxRunner } from "./outbox.ts";
import { createFaceBridgeRepo } from "./repo.ts";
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

/** 跨面协同桥服务门面（2026-12-10 T-0117，设计 2B §4..§5；严守 service.ts ≤ 300 行红线）。 */

export type ForwardFeedbackM2mResult =
  | { kind: "ok"; devFeedbackId: string; deduplicated: boolean }
  | { kind: "not_found" };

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
  flushOutbox(): Promise<void>;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

const silentLog: FaceBridgeLog = { warn: () => undefined, error: () => undefined };

export function createFaceBridgeService(deps: FaceBridgeDeps): FaceBridgeService {
  const repo = deps.repo ?? createFaceBridgeRepo();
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
    async forwardFeedbackM2m({ headerNodeId, body, traceId }) {
      const author = await deps.identity.resolveFeedbackAuthor({
        sourceNode: headerNodeId,
        username: body.authorUsername,
        displayName: body.authorDisplayName,
      });
      if (body.kind === "feedback_submit") {
        const resolvedDevProjectId =
          body.projectSlug !== ""
            ? await deps.resolveDevProjectIdBySlug(body.projectSlug)
            : undefined;
        const outcome = await deps.feedback.ingestForwardedSubmit({
          sourceNode: headerNodeId,
          remoteFeedbackId: body.remoteFeedbackId,
          remoteProjectId: body.remoteProjectId,
          resolvedDevProjectId,
          projectSlug: body.projectSlug,
          authorUserId: author.userId,
          type: body.type,
          text: body.text,
          createdAt: body.createdAt,
          traceId,
        });
        return { kind: "ok", ...outcome };
      }
      return deps.feedback.ingestForwardedReply({
        sourceNode: headerNodeId,
        remoteFeedbackId: body.remoteFeedbackId,
        remotePostId: body.remotePostId,
        authorUserId: author.userId,
        text: body.text,
        at: body.at,
        traceId,
      });
    },
    async writebackFeedbackM2m({ headerNodeId, body }) {
      if (headerNodeId !== "dev") return { kind: "node_mismatch" };
      return { kind: "ok", ...(await deps.feedback.applyWritebackOnProd(body)) };
    },
    enqueueRosterBatch,
    async enqueueFeedbackSubmit(input) {
      if (deps.config.mode !== "prod") return;
      await outbox.enqueue({
        targetNode: "dev",
        kind: "feedback_submit",
        dedupeKey: `feedback_submit:${input.remoteFeedbackId}`,
        payload: { ...input },
      });
    },
    async enqueueFeedbackReply(input) {
      if (deps.config.mode !== "prod") return;
      await outbox.enqueue({
        targetNode: "dev",
        kind: "feedback_reply",
        dedupeKey: `feedback_reply:${input.remotePostId}`,
        payload: { ...input },
      });
    },
    async enqueueFeedbackWriteback(devFeedbackId) {
      if (deps.config.mode !== "dev") return;
      const snapshot = await deps.feedback.readPublicWritebackSnapshot(devFeedbackId);
      if (snapshot === undefined) return;
      await outbox.enqueue({
        targetNode: snapshot.targetNode,
        kind: "feedback_update",
        dedupeKey: `feedback_update:${devFeedbackId}`,
        payload: {
          remoteFeedbackId: snapshot.remoteFeedbackId,
          status: snapshot.status,
          mergeCommit: snapshot.mergeCommit,
          updatedAt: snapshot.updatedAt,
          posts: snapshot.posts,
        },
      });
    },
    flushOutbox: () => outbox.flush(),
    async start() {
      if (deps.config.mode === "prod") {
        await enqueueRosterBatch(await deps.identity.listLocalRoster());
      }
      outbox.start();
    },
    shutdown: () => outbox.shutdown(),
  };
}
