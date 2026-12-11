import type { CurrentUser } from "@nexus/contracts";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { AppEnv } from "@nexus/http-kit";
import type { Timers } from "@nexus/timers";
import type { Context } from "hono";
import type { FaceBridgeRepo } from "./repo.ts";
import type { FaceBridgeGatewayRepo } from "./repo-gateway.ts";
import type { BridgeGatewayOverallHealth } from "./routes-gateway.ts";
import type {
  BridgeFeedbackType,
  BridgeFeedbackStatus,
  PublicReplyPostM2m,
  RosterItemM2m,
} from "./shared-types.ts";
import type { BridgeTransport } from "./transport.ts";

/**
 * 跨面协同桥运行时配置与外部窄端口定义（2026-12-10 T-0117，设计 2B §1.2、§3.1）。
 * 本模块仅依赖基础包，所有与 identity / feedback / projects 的交互均经此处窄端口由组合根注入。
 */

export interface FaceBridgePeerConfig {
  nodeId: string;
  /** 仅驻留进程内存，绝不落库、绝不写日志或响应。 */
  sharedSecret: string;
  /** Dev → Prod 异步回写跨面意见结论的对端基址（可选：未配时仅收不回写）。 */
  baseUrl?: string | undefined;
}

export interface FaceBridgeProdConfig {
  mode: "prod";
  nodeId: string;
  devBaseUrl: string;
  devPublicOrigin: string;
  /** 仅驻留进程内存。 */
  sharedSecret: string;
}

export interface FaceBridgeDevConfig {
  mode: "dev";
  ticketTtlSeconds: number;
  peers: readonly FaceBridgePeerConfig[];
}

export interface FaceBridgeDisabledConfig {
  mode: "disabled";
}

export type FaceBridgeRuntimeConfig =
  | FaceBridgeDisabledConfig
  | FaceBridgeProdConfig
  | FaceBridgeDevConfig;

export interface FaceBridgeLog {
  info?(info: Record<string, unknown>, message: string): void;
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface FaceBridgeIdentityPort {
  listLocalRoster(): Promise<
    Array<{ username: string; displayName: string; status: "active" | "disabled" }>
  >;
  listSyncedUsers(): Promise<
    Array<{ userId: string; username: string; sourceNode: string; syncedAt: string }>
  >;
  getCallerRosterFacts(
    userId: string,
  ): Promise<{ username: string; displayName: string; isDisabled: boolean } | undefined>;
  syncRosterBatch(input: {
    headerNodeId: string;
    users: readonly RosterItemM2m[];
    traceId?: string | undefined;
  }): Promise<
    | { kind: "ok"; synced: number; skippedLocal: number; skippedPeerConflict: number }
    | { kind: "node_mismatch" }
  >;
  resolveTicketTarget(input: {
    headerNodeId: string;
    username: string;
    displayName: string;
    traceId?: string | undefined;
  }): Promise<
    | { kind: "ok"; userId: string; username: string }
    | { kind: "account_conflict" }
    | { kind: "user_disabled" }
  >;
  createBridgeSession(input: {
    userId: string;
    expectedSourceNode: string;
    ip: string;
    traceId?: string | undefined;
  }): Promise<
    { kind: "ok"; user: CurrentUser; token: string; expiresAt: Date } | { kind: "invalid" }
  >;
  resolveFeedbackAuthor(input: {
    sourceNode: string;
    username: string;
    displayName: string;
  }): Promise<{ userId: string; username: string }>;
}

export interface FaceBridgeFeedbackPort {
  ingestForwardedSubmit(input: {
    sourceNode: string;
    remoteFeedbackId: string;
    remoteProjectId: string;
    resolvedDevProjectId?: string | undefined;
    projectSlug: string;
    authorUserId: string;
    type: BridgeFeedbackType;
    text: string;
    createdAt: string;
    traceId?: string | undefined;
  }): Promise<{ devFeedbackId: string; deduplicated: boolean }>;

  ingestForwardedReply(input: {
    sourceNode: string;
    remoteFeedbackId: string;
    remotePostId: string;
    authorUserId: string;
    text: string;
    at: string;
    traceId?: string | undefined;
  }): Promise<{ kind: "ok"; devFeedbackId: string; deduplicated: boolean } | { kind: "not_found" }>;

  readPublicWritebackSnapshot(devFeedbackId: string): Promise<
    | {
        targetNode: string;
        remoteFeedbackId: string;
        status: BridgeFeedbackStatus;
        mergeCommit: string | null;
        updatedAt: string;
        posts: PublicReplyPostM2m[];
      }
    | undefined
  >;

  applyWritebackOnProd(input: {
    remoteFeedbackId: string;
    status: BridgeFeedbackStatus;
    mergeCommit: string | null;
    updatedAt: string;
    posts: readonly PublicReplyPostM2m[];
  }): Promise<{ updated: boolean }>;
}

export interface LocalGatewayRouteNativeParams {
  temperature?: number | undefined;
  top_p?: number | undefined;
  max_tokens?: number | undefined;
}

export interface LocalGatewayProviderSummary {
  id: string;
  slug: string;
  name: string;
  models: readonly string[];
}

export interface LocalGatewayRouteSummary {
  capability: string;
  model: string;
  providerId: string | null;
  params: LocalGatewayRouteNativeParams;
  note: string;
  updatedAt: string;
}

export interface FaceBridgeAiGatewayPort {
  readSnapshot(): Promise<{
    overallHealth: BridgeGatewayOverallHealth;
    okProviders: number;
    totalProviders: number;
    defaultCapability: string;
    strictModels: boolean;
    providers: readonly LocalGatewayProviderSummary[];
    routes: readonly LocalGatewayRouteSummary[];
  }>;
  upsertRoute(input: {
    actorId: string;
    capability: string;
    providerId: string | null;
    model: string;
    params?: LocalGatewayRouteNativeParams | undefined;
    note: string;
    traceId?: string | undefined;
  }): Promise<
    | { kind: "ok"; route: LocalGatewayRouteSummary }
    | { kind: "invalid"; status: 400 | 404 | 422; code: string; message: string }
  >;
}

export interface FaceBridgeTuning {
  maxBodyBytes: number;
  maxActiveTickets: number;
  cleanupIntervalMs: number;
  outboxTickMs: number;
  shutdownWaitMs: number;
}

export const DEFAULT_FACE_BRIDGE_TUNING: FaceBridgeTuning = {
  maxBodyBytes: 256 * 1024,
  maxActiveTickets: 1000,
  cleanupIntervalMs: 60_000,
  outboxTickMs: 1_000,
  shutdownWaitMs: 2_000,
};

export interface FaceBridgeDeps {
  db: Db;
  config: FaceBridgeRuntimeConfig;
  identity: FaceBridgeIdentityPort;
  feedback: FaceBridgeFeedbackPort;
  aiGateway?: FaceBridgeAiGatewayPort | undefined;
  includeLocalGateway?: boolean | undefined;
  resolveDevProjectIdBySlug: (slug: string) => Promise<string | undefined>;
  setSessionCookie: (c: Context<AppEnv>, token: string) => void;
  clientIp: (c: Context<AppEnv>) => string;
  eventLog?:
    | (Pick<EventLog, "emit"> & Partial<Pick<EventLog, "listAfter" | "subscribe" | "notify">>)
    | undefined;
  repo?: FaceBridgeRepo | undefined;
  gatewayRepo?: FaceBridgeGatewayRepo | undefined;
  transport?: BridgeTransport | undefined;
  timers?: Timers | undefined;
  now?: (() => Date) | undefined;
  log?: FaceBridgeLog | undefined;
  tuning?: Partial<FaceBridgeTuning> | undefined;
}
