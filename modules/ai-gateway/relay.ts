import type { TimerHandle } from "@nexus/timers";
import type { AuthenticatedGatewayApp } from "./apps.ts";
import { AiGatewayError, aiGatewayErrorCodes } from "./codes.ts";
import { OutboundError, openUpstream, type UpstreamResponseHandle } from "./outbound.ts";
import { recordRelayUsageTx } from "./relay-record.ts";
import { buildSseRelayResponse, collectNonStreamRelayResponse } from "./relay-stream.ts";
import {
  cleanRouteParams,
  combineNotes,
  lexCompare,
  lookupCredential,
  resolveRelayRoute,
  rewriteRelayBody,
  utcDayOf,
} from "./rules.ts";
import type { ProviderRow } from "./schema.ts";
import type { CapabilitiesShape, RelayBodyInput } from "./schemas-relay.ts";
import { SemaphoreError, type BoundedSemaphore, type SemaphoreLease } from "./semaphore.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * OpenAI 兼容中继编排（GW-23、GW-24、GW-30、GW-32..GW-40、GW-46，2026-12-06）。
 * 响应透传与收尾在 relay-stream.ts，同事务记账与发事件在 relay-record.ts。
 */

export type RelayPostPath = "/chat/completions" | "/embeddings" | "/completions" | "/responses";

export interface RelayService {
  getCapabilities(app: AuthenticatedGatewayApp): CapabilitiesShape;
  relayModels(
    app: AuthenticatedGatewayApp,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<Response>;
  relayPost(
    app: AuthenticatedGatewayApp,
    path: RelayPostPath,
    body: RelayBodyInput,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<Response>;
  whenIdle(): Promise<void>;
  shutdownWait(): Promise<void>;
}

export function createRelayService(
  ctx: AiGatewayContext,
  semaphore: BoundedSemaphore,
): RelayService {
  const { db, usageRepo, limits, tuning, timers } = ctx.deps;
  const activeFlights = new Set<Promise<void>>();

  function trackFlight(): () => void {
    let resolveFlight: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      resolveFlight = resolve;
    });
    activeFlights.add(promise);
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      activeFlights.delete(promise);
      resolveFlight?.();
    };
  }

  function resolveProviderAndAuth(providerId: string | null): {
    provider: ProviderRow;
    authHeader: string | undefined;
  } {
    const snap = ctx.snapshot.get();
    if (providerId === null) {
      throw new AiGatewayError(
        503,
        aiGatewayErrorCodes.providerUnconfigured,
        "AI 网关尚未配置可用的目标供应商",
      );
    }
    const provider = snap.providers.find((p) => p.id === providerId);
    if (provider === undefined) {
      throw new AiGatewayError(
        503,
        aiGatewayErrorCodes.providerUnconfigured,
        "目标供应商不存在或已删除",
      );
    }
    if (provider.apiKeyEnvVar === "") {
      return { provider, authHeader: undefined };
    }
    const secret = lookupCredential(provider.apiKeyEnvVar, ctx.deps.env);
    if (secret === undefined) {
      throw new AiGatewayError(
        503,
        aiGatewayErrorCodes.providerUnconfigured,
        `目标供应商的凭据环境变量 ${provider.apiKeyEnvVar} 未设置`,
      );
    }
    return { provider, authHeader: `Bearer ${secret}` };
  }

  async function enforceQuota(app: AuthenticatedGatewayApp): Promise<void> {
    if (app.quotaDaily === null) return;
    const usedToday = await usageRepo.sumTokensForAppDay(db, app.appSlug, utcDayOf(ctx.now()));
    if (usedToday >= app.quotaDaily) {
      throw new AiGatewayError(
        429,
        aiGatewayErrorCodes.quotaExceeded,
        `应用 "${app.appSlug}" 今日（UTC）令牌配额已用尽`,
        { quotaDaily: app.quotaDaily, usedToday },
      );
    }
  }

  async function acquireLease(signal: AbortSignal): Promise<SemaphoreLease> {
    try {
      return await semaphore.acquire(signal);
    } catch (err: unknown) {
      if (err instanceof SemaphoreError && err.kind === "overloaded") {
        throw new AiGatewayError(
          503,
          aiGatewayErrorCodes.overloaded,
          "AI 网关当前并发请求已满，请稍后重试",
        );
      }
      throw new AiGatewayError(
        ctx.isStopping() ? 503 : 502,
        ctx.isStopping() ? aiGatewayErrorCodes.disabled : aiGatewayErrorCodes.upstreamUnreachable,
        ctx.isStopping() ? "AI 网关正在关停" : "请求在排队期间已中止",
      );
    }
  }

  async function executeUpstream(params: {
    app: AuthenticatedGatewayApp;
    method: "GET" | "POST";
    path: string;
    capability: string;
    targetModel: string;
    provider: ProviderRow;
    authHeader: string | undefined;
    bodyText?: string;
    acceptStream: boolean;
    note: string;
    requestId: string;
    signal?: AbortSignal | undefined;
  }): Promise<Response> {
    const combined =
      params.signal === undefined
        ? ctx.shutdownSignal
        : AbortSignal.any([params.signal, ctx.shutdownSignal]);
    const lease = await acquireLease(combined);
    const startedAt = performance.now();
    let handle: UpstreamResponseHandle | undefined;

    try {
      handle = await openUpstream({
        url: `${params.provider.baseUrl}${params.path}`,
        method: params.method,
        headers: {
          accept: params.acceptStream ? "text/event-stream, application/json" : "application/json",
          ...(params.bodyText === undefined ? {} : { "content-type": "application/json" }),
          ...(params.authHeader === undefined ? {} : { authorization: params.authHeader }),
        },
        ...(params.bodyText === undefined ? {} : { body: params.bodyText }),
        timeoutMs: limits.relayTimeoutMs,
        timers,
        signal: combined,
      });
    } catch (err: unknown) {
      lease.release();
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const kind = err instanceof OutboundError ? err.kind : "refused";
      const isTimeout = kind === "timeout";
      const isAborted = kind === "aborted";
      await recordRelayUsageTx(ctx, {
        appSlug: params.app.appSlug,
        path: params.path,
        capability: params.capability,
        model: params.targetModel,
        providerSlug: params.provider.slug,
        stream: params.acceptStream,
        status: isTimeout ? 504 : isAborted ? 499 : 502,
        latencyMs,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        usageSource: "unavailable",
        note: isAborted ? combineNotes(params.note, "client_aborted") : params.note,
        requestId: params.requestId,
      });
      if (isTimeout) {
        throw new AiGatewayError(504, aiGatewayErrorCodes.upstreamTimeout, "等待上游模型响应超时");
      }
      if (isAborted && ctx.isStopping()) {
        throw new AiGatewayError(503, aiGatewayErrorCodes.disabled, "AI 网关正在关停");
      }
      throw new AiGatewayError(
        502,
        aiGatewayErrorCodes.upstreamUnreachable,
        "无法连接上游模型服务",
      );
    }

    const baseParams = {
      ctx,
      handle,
      lease,
      appSlug: params.app.appSlug,
      path: params.path,
      capability: params.capability,
      targetModel: params.targetModel,
      providerSlug: params.provider.slug,
      baseNote: params.note,
      requestId: params.requestId,
      startedAt,
    };

    const isSse =
      handle.status >= 200 &&
      handle.status < 300 &&
      handle.contentType.toLowerCase().includes("text/event-stream");
    if (isSse) {
      return buildSseRelayResponse({ ...baseParams, onSettled: trackFlight() });
    }
    return collectNonStreamRelayResponse(baseParams);
  }

  return {
    getCapabilities(app) {
      const snap = ctx.snapshot.get();
      const sorted = [...snap.routes].sort((a, b) => lexCompare(a.capability, b.capability));
      const models: Record<string, string> = {};
      for (const route of sorted) models[route.capability] = route.model;
      return {
        app: app.appSlug,
        enabled: snap.config.enabled,
        capabilities: sorted.map((r) => r.capability),
        models,
        defaultCapability: snap.config.defaultCapability,
        strictModels: snap.config.strictModels,
      };
    },

    async relayModels(app, requestId, signal) {
      const snap = ctx.snapshot.get();
      if (ctx.isStopping() || !snap.config.enabled) {
        throw new AiGatewayError(503, aiGatewayErrorCodes.disabled, "AI 网关未启用");
      }
      if (snap.routes.length > 0) {
        const sorted = [...snap.routes].sort((a, b) => lexCompare(a.capability, b.capability));
        return new Response(
          JSON.stringify({
            object: "list",
            data: sorted.map((r) => ({ id: r.capability, object: "model", owned_by: "nexus" })),
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "x-request-id": requestId,
            },
          },
        );
      }
      const { provider, authHeader } = resolveProviderAndAuth(snap.config.defaultProviderId);
      await enforceQuota(app);
      return executeUpstream({
        app,
        method: "GET",
        path: "/models",
        capability: "",
        targetModel: "",
        provider,
        authHeader,
        acceptStream: false,
        note: "",
        requestId,
        signal,
      });
    },

    async relayPost(app, path, body, requestId, signal) {
      const snap = ctx.snapshot.get();
      if (ctx.isStopping() || !snap.config.enabled) {
        throw new AiGatewayError(503, aiGatewayErrorCodes.disabled, "AI 网关未启用");
      }
      const resolution = resolveRelayRoute(
        body.model,
        snap.routes.map((r) => ({
          capability: r.capability,
          model: r.model,
          providerId: r.providerId,
          params: cleanRouteParams(r.params),
        })),
        snap.config,
      );
      if (!resolution.ok) {
        throw new AiGatewayError(
          400,
          aiGatewayErrorCodes.unknownCapability,
          `严格模式下未登记的能力名 "${String(body.model ?? "")}"`,
          { allowed: resolution.allowed },
        );
      }
      const { provider, authHeader } = resolveProviderAndAuth(resolution.providerId);
      await enforceQuota(app);
      const rewritten = rewriteRelayBody(body, {
        path,
        mode: resolution.mode,
        model: resolution.model,
        defaultParams: resolution.params,
        supportsStreamUsage: provider.supportsStreamUsage,
      });
      return executeUpstream({
        app,
        method: "POST",
        path,
        capability: resolution.capability,
        targetModel: resolution.model,
        provider,
        authHeader,
        bodyText: JSON.stringify(rewritten),
        acceptStream: rewritten.stream === true,
        note: resolution.note,
        requestId,
        signal,
      });
    },

    async whenIdle() {
      while (activeFlights.size > 0) await Promise.all(activeFlights);
    },

    async shutdownWait() {
      if (activeFlights.size === 0) return;
      await new Promise<void>((resolve) => {
        let waitHandle: TimerHandle | undefined;
        const finish = (): void => {
          if (waitHandle !== undefined) {
            timers.clear(waitHandle);
            waitHandle = undefined;
          }
          resolve();
        };
        waitHandle = timers.set(finish, tuning.shutdownWaitMs);
        void Promise.all(activeFlights).then(finish, finish);
      });
    },
  };
}
