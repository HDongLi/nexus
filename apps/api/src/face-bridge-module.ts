import { AiGatewayError, type AiGatewayModule } from "@nexus/ai-gateway";
import {
  createFaceBridgeModule,
  type BridgeTransport,
  type FaceBridgeAiGatewayPort,
  type FaceBridgeDevConfig,
  type FaceBridgeDisabledConfig,
  type FaceBridgeGatewayRepo,
  type FaceBridgeModule,
  type FaceBridgeProdConfig,
  type FaceBridgeRepo,
  type FaceBridgeRuntimeConfig,
  type FaceBridgeTuning,
} from "@nexus/face-bridge";
import { createFeedbackBridgePort, type FeedbackDeps } from "@nexus/feedback";
import { createIdentityBridgePort, type FaceMode, type IdentityModule } from "@nexus/identity";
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
  gatewayRepo?: FaceBridgeGatewayRepo | undefined;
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

export function buildFaceBridgeAiGatewayPort(aiGateway: AiGatewayModule): FaceBridgeAiGatewayPort {
  return {
    async readSnapshot() {
      const [health, routesOut, providers] = await Promise.all([
        Promise.resolve(aiGateway.service.health()),
        aiGateway.service.listRoutes(),
        aiGateway.service.listProviders(),
      ]);
      return {
        overallHealth: health.overall,
        okProviders: health.okProviders,
        totalProviders: health.totalProviders,
        defaultCapability: routesOut.defaultCapability,
        strictModels: routesOut.strictModels,
        providers: providers.map((p) => ({
          id: p.id,
          slug: p.slug,
          name: p.name,
          models: p.models,
        })),
        routes: routesOut.routes.map((r) => ({
          capability: r.capability,
          model: r.model,
          providerId: r.providerId,
          params: r.params,
          note: r.note,
          updatedAt: r.updatedAt,
        })),
      };
    },
    async upsertRoute(req) {
      try {
        const saved = await aiGateway.service.upsertRoute(
          req.actorId,
          req.capability,
          {
            model: req.model,
            providerId: req.providerId,
            ...(req.params === undefined ? {} : { params: req.params }),
            note: req.note,
          },
          req.traceId,
        );
        return {
          kind: "ok",
          route: {
            capability: saved.capability,
            model: saved.model,
            providerId: saved.providerId,
            params: saved.params,
            note: saved.note,
            updatedAt: saved.updatedAt,
          },
        };
      } catch (err: unknown) {
        if (err instanceof AiGatewayError) {
          const status = err.status === 400 || err.status === 404 ? err.status : 422;
          return { kind: "invalid", status, code: err.code, message: err.message };
        }
        throw err;
      }
    },
  };
}

export function wireFaceBridge(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    faceMode?: FaceMode | undefined;
    faceBridge?: FaceBridgeOptions | undefined;
  },
  parts: {
    identity: IdentityModule;
    projects: ProjectsModule;
    aiGateway: AiGatewayModule;
    eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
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
    aiGateway: buildFaceBridgeAiGatewayPort(parts.aiGateway),
    includeLocalGateway: (input.faceMode ?? "all") === "all",
    resolveDevProjectIdBySlug: async (slug) => {
      const found = await parts.projects.service.bySlug(slug);
      return found?.id;
    },
    setSessionCookie: (c, token) => parts.identity.sessionCookie.set(c, token),
    clientIp,
    eventLog: parts.eventLog,
    repo: input.faceBridge?.repo,
    gatewayRepo: input.faceBridge?.gatewayRepo,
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
