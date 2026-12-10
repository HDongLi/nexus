import {
  createFaceBridgeModule,
  type BridgeTransport,
  type FaceBridgeDevConfig,
  type FaceBridgeDisabledConfig,
  type FaceBridgeModule,
  type FaceBridgeProdConfig,
  type FaceBridgeRepo,
  type FaceBridgeRuntimeConfig,
  type FaceBridgeTuning,
} from "@nexus/face-bridge";
import { createFeedbackBridgePort, type FeedbackDeps } from "@nexus/feedback";
import { createIdentityBridgePort, type IdentityModule } from "@nexus/identity";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { ProjectsModule } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";
import { clientIp } from "./http/client-ip.ts";

/**
 * 跨面协同桥组合根无环装配（2026-12-10 T-0117，设计 2B §1.2、§6）：
 * - 支持直接传入 `{ mode: "prod", ... }` 或 `{ mode: "dev", ... }`（以及可选测试替换件 timers/transport/repo/tuning）；
 * - 将 identity/bridge-port、feedback/bridge-port 与 projects.service.bySlug 双向无环接入 face-bridge。
 */

export interface FaceBridgeTestOverrides {
  repo?: FaceBridgeRepo | undefined;
  transport?: BridgeTransport | undefined;
  timers?: Timers | undefined;
  tuning?: Partial<FaceBridgeTuning> | undefined;
}

export type FaceBridgeProdOption = Omit<FaceBridgeProdConfig, "devPublicOrigin"> & {
  devPublicOrigin?: string | undefined;
} & FaceBridgeTestOverrides;

export type FaceBridgeDevOption = Omit<FaceBridgeDevConfig, "ticketTtlSeconds"> & {
  ticketTtlSeconds?: number | undefined;
} & FaceBridgeTestOverrides;

export type FaceBridgeDisabledOption = FaceBridgeDisabledConfig & FaceBridgeTestOverrides;

export type FaceBridgeOptions =
  | FaceBridgeDisabledOption
  | FaceBridgeProdOption
  | FaceBridgeDevOption;

export function normalizeFaceBridgeRuntimeConfig(
  option: FaceBridgeOptions | undefined,
): FaceBridgeRuntimeConfig {
  if (option === undefined || option.mode === "disabled") {
    return { mode: "disabled" };
  }
  if (option.mode === "prod") {
    return {
      mode: "prod",
      nodeId: option.nodeId,
      devBaseUrl: option.devBaseUrl,
      devPublicOrigin: option.devPublicOrigin ?? new URL(option.devBaseUrl).origin,
      sharedSecret: option.sharedSecret,
    };
  }
  return {
    mode: "dev",
    ticketTtlSeconds: option.ticketTtlSeconds ?? 60,
    peers: option.peers,
  };
}

export function wireFaceBridge(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    faceBridge?: FaceBridgeOptions | undefined;
  },
  parts: {
    identity: IdentityModule;
    projects: ProjectsModule;
    eventLog: Pick<EventLog, "emit">;
  },
): FaceBridgeModule {
  const config = normalizeFaceBridgeRuntimeConfig(input.faceBridge);
  const identityPort = createIdentityBridgePort({
    db: input.db,
    eventLog: parts.eventLog,
    now: input.now,
    log: input.log,
  });
  const feedbackPort = createFeedbackBridgePort({
    db: input.db,
    eventLog: parts.eventLog,
    now: input.now,
  });

  return createFaceBridgeModule({
    db: input.db,
    config,
    identity: identityPort,
    feedback: feedbackPort,
    resolveDevProjectIdBySlug: async (slug) => {
      const found = await parts.projects.service.bySlug(slug);
      return found?.id;
    },
    setSessionCookie: (c, token) => parts.identity.sessionCookie.set(c, token),
    clientIp,
    eventLog: parts.eventLog,
    repo: input.faceBridge?.repo,
    transport: input.faceBridge?.transport,
    timers: input.faceBridge?.timers,
    tuning: input.faceBridge?.tuning,
    now: input.now,
    log: input.log,
  });
}

export function buildFeedbackBridgeHooks(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    faceBridge?: FaceBridgeOptions | undefined;
  },
  parts: {
    eventLog: Pick<EventLog, "emit">;
    faceBridgeOf: () => FaceBridgeModule | undefined;
  },
): {
  managedOnDev: boolean;
  onProdFeedbackCreated?: FeedbackDeps["onProdFeedbackCreated"];
  onProdFeedbackReplied?: FeedbackDeps["onProdFeedbackReplied"];
  onDevRemoteFeedbackChanged?: FeedbackDeps["onDevRemoteFeedbackChanged"];
} {
  const config = normalizeFaceBridgeRuntimeConfig(input.faceBridge);
  if (config.mode === "disabled") {
    return { managedOnDev: false };
  }
  if (config.mode === "dev") {
    return {
      managedOnDev: false,
      onDevRemoteFeedbackChanged: async (itemId) => {
        await parts.faceBridgeOf()?.service.enqueueFeedbackWriteback(itemId);
      },
    };
  }
  const identityPort = createIdentityBridgePort({
    db: input.db,
    eventLog: parts.eventLog,
    now: input.now,
    log: input.log,
  });
  const resolveAuthor = async (
    userId: string,
    username: string | undefined,
    displayName: string | undefined,
  ) =>
    username !== undefined && displayName !== undefined
      ? { username, displayName }
      : identityPort.getCallerRosterFacts(userId);

  return {
    managedOnDev: true,
    onProdFeedbackCreated: async (notice) => {
      const fb = parts.faceBridgeOf();
      if (fb === undefined) return;
      const author = await resolveAuthor(
        notice.createdById,
        notice.authorUsername,
        notice.authorDisplayName,
      );
      if (author === undefined) return;
      await fb.service.enqueueFeedbackSubmit({
        remoteFeedbackId: notice.itemId,
        remoteProjectId: notice.projectId,
        projectSlug: notice.projectSlug,
        type: notice.type,
        text: notice.text,
        authorUsername: author.username,
        authorDisplayName: author.displayName,
        createdAt: notice.createdAt,
      });
    },
    onProdFeedbackReplied: async (notice) => {
      const fb = parts.faceBridgeOf();
      if (fb === undefined) return;
      const author = await resolveAuthor(
        notice.createdById,
        notice.authorUsername,
        notice.authorDisplayName,
      );
      if (author === undefined) return;
      await fb.service.enqueueFeedbackReply({
        remoteFeedbackId: notice.itemId,
        remotePostId: notice.postId,
        authorUsername: author.username,
        authorDisplayName: author.displayName,
        text: notice.text,
        at: notice.at,
      });
    },
  };
}
