import { AiGatewayError, type AiGatewayModule } from "@nexus/ai-gateway";
import {
  createCyberneticsModule,
  type CyberneticsApprovalsRepo,
  type CyberneticsGatewayPort,
  type CyberneticsInspection,
  type CyberneticsModule,
  type CyberneticsQueuePort,
  type CyberneticsRepo,
  type CyberneticsTuning,
} from "@nexus/cybernetics";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import {
  toBridgeRouteParams,
  toNativeRouteParams,
  type FaceBridgeModule,
} from "@nexus/face-bridge";
import type { InspectionModule } from "@nexus/inspection";
import type { ProjectsModule } from "@nexus/projects";
import type { QueueModule } from "@nexus/queue";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";

/**
 * 去官僚化控制芯核组合根无环接线（2026-12-10 T-0121，设计 3B §4、§6.1）：
 * 显式拼接 queue.service.{enqueueInternal,taskFactsOf}、faceBridge.service.{listAiGatewayNodes,dispatchAiGatewayRoute}、
 * aiGateway.service（一体模式本机网关）与 projects.service.bySlug，下游模块对 cybernetics 零反向感知。
 */

export interface CyberneticsOptions {
  repo?: CyberneticsRepo | undefined;
  approvalsRepo?: CyberneticsApprovalsRepo | undefined;
  queue?: CyberneticsQueuePort | undefined;
  gateway?: CyberneticsGatewayPort | undefined;
  inspect?: CyberneticsInspection | undefined;
  timers?: Timers | undefined;
  tuning?: Partial<CyberneticsTuning> | undefined;
}

export function buildCyberneticsQueuePort(queue: QueueModule): CyberneticsQueuePort {
  return {
    async enqueueInternal(req) {
      const out = await queue.service.enqueueInternal({
        projectId: req.projectId,
        text: req.text,
        priority: req.priority,
        source: req.source,
        ...(req.dedupeKey === undefined ? {} : { dedupeKey: req.dedupeKey }),
        ...(req.createdById === undefined ? {} : { createdById: req.createdById }),
        ...(req.traceId === undefined ? {} : { traceId: req.traceId }),
      });
      if (out.kind === "created") return { kind: "created", taskId: out.task.id };
      if (out.kind === "existing") return { kind: "existing", taskId: out.task.id };
      if (out.kind === "blocked") {
        return { kind: "blocked", reason: "排障指令被安检凭据规则拦截" };
      }
      return { kind: "invalid", reason: out.reason };
    },
    async taskFactsOf(taskId) {
      const facts = await queue.service.taskFactsOf(taskId);
      if (facts === undefined) return undefined;
      return { id: taskId, projectId: facts.projectId, status: facts.status };
    },
  };
}

export function buildCyberneticsGatewayPort(parts: {
  faceBridge: FaceBridgeModule;
  aiGateway: AiGatewayModule;
  eventLog: Pick<EventLog, "notify">;
}): CyberneticsGatewayPort {
  return {
    async getNodeSnapshot(targetNode) {
      const nodes = await parts.faceBridge.service.listAiGatewayNodes();
      const hit = nodes.find((n) => n.nodeId === targetNode);
      if (hit !== undefined) return hit;
      if (targetNode !== "local") return undefined;

      const [health, routesOut, providers] = await Promise.all([
        Promise.resolve(parts.aiGateway.service.health()),
        parts.aiGateway.service.listRoutes(),
        parts.aiGateway.service.listProviders(),
      ]);
      return {
        nodeId: "local",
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
          providerSlug:
            r.providerId === null
              ? null
              : (providers.find((p) => p.id === r.providerId)?.slug ?? null),
          params: toBridgeRouteParams(r.params),
          note: r.note,
          updatedAt: r.updatedAt,
        })),
      };
    },

    async applyRoute(req) {
      if (req.targetNode === "local") {
        try {
          const providers = await parts.aiGateway.service.listProviders();
          let resolvedProviderId = req.providerId;
          if (resolvedProviderId === null && req.providerSlug != null && req.providerSlug !== "") {
            const slugLower = req.providerSlug.trim().toLowerCase();
            const found = providers.find((p) => p.slug === slugLower);
            if (found === undefined) {
              return {
                kind: "rejected",
                status: 422,
                message: `本机不存在短名为 "${req.providerSlug}" 的供应商`,
              };
            }
            resolvedProviderId = found.id;
          }
          const nativeParams = toNativeRouteParams(req.params);
          const saved = await parts.aiGateway.service.upsertRoute(
            req.actorId,
            req.capability,
            {
              model: req.model,
              providerId: resolvedProviderId,
              ...(nativeParams === undefined ? {} : { params: nativeParams }),
              note: req.note,
            },
            req.traceId,
          );
          parts.eventLog.notify();
          const providerSlug =
            saved.providerId === null
              ? null
              : (providers.find((p) => p.id === saved.providerId)?.slug ?? null);
          return {
            kind: "ok",
            nodeId: "local",
            route: {
              capability: saved.capability,
              model: saved.model,
              providerId: saved.providerId,
              providerSlug,
              params: toBridgeRouteParams(saved.params),
              note: saved.note,
              updatedAt: saved.updatedAt,
            },
          };
        } catch (err: unknown) {
          if (err instanceof AiGatewayError) {
            return { kind: "rejected", status: 422, message: err.message };
          }
          throw err;
        }
      }

      const dispatched = await parts.faceBridge.service.dispatchAiGatewayRoute(req.targetNode, {
        approvalId: req.approvalId,
        actorId: req.actorId,
        capability: req.capability,
        providerId: req.providerId,
        providerSlug: req.providerSlug ?? null,
        model: req.model,
        ...(req.params === undefined ? {} : { params: req.params }),
        note: req.note,
      });
      if (dispatched.kind === "ok") {
        return { kind: "ok", nodeId: dispatched.nodeId, route: dispatched.route };
      }
      if (dispatched.kind === "rejected") {
        return { kind: "rejected", status: 422, message: dispatched.message };
      }
      return { kind: "unreachable", status: 502, message: dispatched.message };
    },
  };
}

export function wireCybernetics(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    cybernetics?: CyberneticsOptions | undefined;
    fallbackInspect?: CyberneticsInspection | undefined;
  },
  parts: {
    projects: ProjectsModule;
    queue: QueueModule;
    faceBridge: FaceBridgeModule;
    aiGateway: AiGatewayModule;
    inspection: InspectionModule;
    eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  },
): CyberneticsModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.cybernetics;
  return createCyberneticsModule({
    db: input.db,
    eventLog: parts.eventLog,
    queue: options?.queue ?? buildCyberneticsQueuePort(parts.queue),
    gateway:
      options?.gateway ??
      buildCyberneticsGatewayPort({
        faceBridge: parts.faceBridge,
        aiGateway: parts.aiGateway,
        eventLog: parts.eventLog,
      }),
    resolveProjectIdBySlug: async (slug) => {
      const found = await parts.projects.service.bySlug(slug);
      return found?.id;
    },
    inspect: options?.inspect ?? input.fallbackInspect ?? parts.inspection.inspect,
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.approvalsRepo === undefined ? {} : { approvalsRepo: options.approvalsRepo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    log: input.log,
    ...clock,
  });
}
