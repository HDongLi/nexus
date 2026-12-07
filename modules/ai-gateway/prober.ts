import type { TimerHandle } from "@nexus/timers";
import { HEALTH_CHANGED, type OverallHealthStatus } from "./events.ts";
import { OutboundError, requestJson } from "./outbound.ts";
import { computeHealthOverall, lookupCredential } from "./rules.ts";
import type { ProviderRow } from "./schema.ts";
import type { AiGatewayHealthShape, ProviderProbeShape } from "./schemas.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * AI 网关后台异步健康巡检器（GW-41..GW-45，设计 P5「后台巡检」，2026-12-06）。
 *
 * - GET /health 只读内存快照，零上游网络请求（GW-41）。
 * - 经 @nexus/timers 运行：每轮结束后 60 秒约下一轮（绝不叠拍）；单轮至多 4 并发探测去重后的目标供应商。
 * - 首轮完成建立基线，此后仅在 overall 真正跃迁时发 ai-gateway.health.changed（GW-44）。
 * - 网关停用或无目标时清空定时器、重置快照为 disabled/unconfigured（GW-42）。
 * - 关停时清定时器、中止在途请求、至多等 shutdownWaitMs 且确保 timers.pendingCount() === 0（GW-45）。
 */

export interface GatewayProber {
  start(): void;
  wake(): void;
  runRound(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
  health(): AiGatewayHealthShape;
}

function resolveProbeTargets(ctx: AiGatewayContext): {
  enabled: boolean;
  targets: ProviderRow[];
} {
  const snap = ctx.snapshot.get();
  if (!snap.config.enabled) return { enabled: false, targets: [] };

  const providerById = new Map(snap.providers.map((p) => [p.id, p]));
  const targetIds = new Set<string>();
  if (snap.routes.length > 0) {
    for (const route of snap.routes) {
      const pid = route.providerId ?? snap.config.defaultProviderId;
      if (pid !== null && providerById.has(pid)) targetIds.add(pid);
    }
  } else if (
    snap.config.defaultProviderId !== null &&
    providerById.has(snap.config.defaultProviderId)
  ) {
    targetIds.add(snap.config.defaultProviderId);
  }
  const targets = snap.providers.filter((p) => targetIds.has(p.id));
  return { enabled: true, targets };
}

async function probeOne(
  ctx: AiGatewayContext,
  provider: ProviderRow,
  signal: AbortSignal,
): Promise<ProviderProbeShape> {
  const base = {
    providerId: provider.id,
    slug: provider.slug,
    name: provider.name,
    baseUrl: provider.baseUrl,
  };
  let authHeader: string | undefined;
  if (provider.apiKeyEnvVar !== "") {
    const secret = lookupCredential(provider.apiKeyEnvVar, ctx.deps.env);
    if (secret === undefined) {
      return {
        ...base,
        status: "unconfigured",
        httpStatus: null,
        latencyMs: null,
        checkedAt: ctx.now().toISOString(),
        reason: `凭据环境变量 ${provider.apiKeyEnvVar} 未设置`,
      };
    }
    authHeader = `Bearer ${secret}`;
  }

  const startedAt = performance.now();
  try {
    const reply = await requestJson({
      url: `${provider.baseUrl}/models`,
      method: "GET",
      headers: {
        accept: "application/json",
        ...(authHeader === undefined ? {} : { authorization: authHeader }),
      },
      timeoutMs: ctx.deps.tuning.probeTimeoutMs,
      maxBytes: ctx.deps.tuning.probeMaxBytes,
      timers: ctx.deps.timers,
      signal,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const checkedAt = ctx.now().toISOString();
    if (reply.status >= 200 && reply.status < 300) {
      return { ...base, status: "up", httpStatus: reply.status, latencyMs, checkedAt, reason: "" };
    }
    if (reply.status === 404) {
      return {
        ...base,
        status: "up",
        httpStatus: 404,
        latencyMs,
        checkedAt,
        reason: "上游无 /models 端点，网络可达",
      };
    }
    if (reply.status === 401 || reply.status === 403) {
      ctx.deps.log.warn(
        { providerSlug: provider.slug, status: reply.status },
        "AI 网关健康巡检被上游拒绝凭据",
      );
      return {
        ...base,
        status: "down",
        httpStatus: reply.status,
        latencyMs,
        checkedAt,
        reason: "上游拒绝凭据",
      };
    }
    return {
      ...base,
      status: "down",
      httpStatus: reply.status,
      latencyMs,
      checkedAt,
      reason: `上游返回 HTTP ${String(reply.status)}`,
    };
  } catch (err: unknown) {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const checkedAt = ctx.now().toISOString();
    if (err instanceof OutboundError) {
      if (err.kind === "timeout") {
        return {
          ...base,
          status: "down",
          httpStatus: null,
          latencyMs,
          checkedAt,
          reason: "探测超时",
        };
      }
      if (err.kind === "too_large") {
        return {
          ...base,
          status: "down",
          httpStatus: err.status ?? null,
          latencyMs,
          checkedAt,
          reason: "上游响应超过上限",
        };
      }
    }
    return {
      ...base,
      status: "down",
      httpStatus: null,
      latencyMs,
      checkedAt,
      reason: "无法连接上游",
    };
  }
}

async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!);
    }
  };
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () =>
    runWorker(),
  );
  await Promise.all(workers);
  return results;
}

export function createGatewayProber(ctx: AiGatewayContext): GatewayProber {
  let state: AiGatewayHealthShape = {
    enabled: false,
    overall: "disabled",
    totalProviders: 0,
    okProviders: 0,
    checkedAt: "",
    probes: [],
  };
  let baselineOverall: OverallHealthStatus | undefined;
  let running = false;
  let stopping = false;
  let again = false;
  let timer: TimerHandle | undefined;
  let inFlight: Promise<void> | undefined;
  let controller: AbortController | undefined;

  function clearTimer(): void {
    if (timer !== undefined) {
      ctx.deps.timers.clear(timer);
      timer = undefined;
    }
  }

  function resetInactive(enabled: boolean): void {
    clearTimer();
    baselineOverall = undefined;
    state = {
      enabled,
      overall: enabled ? "unconfigured" : "disabled",
      totalProviders: 0,
      okProviders: 0,
      checkedAt: "",
      probes: [],
    };
  }

  function sync(): void {
    if (stopping || running) return;
    const { enabled, targets } = resolveProbeTargets(ctx);
    if (!enabled || targets.length === 0) {
      resetInactive(enabled);
      return;
    }
    if (timer === undefined) {
      timer = ctx.deps.timers.set(() => {
        timer = undefined;
        void round();
      }, ctx.deps.tuning.probeIntervalMs);
    }
  }

  function primeUnknown(targets: readonly ProviderRow[]): void {
    if (state.checkedAt !== "" && state.enabled && state.totalProviders === targets.length) return;
    state = {
      enabled: true,
      overall: "unknown",
      totalProviders: targets.length,
      okProviders: 0,
      checkedAt: "",
      probes: targets.map((p) => ({
        providerId: p.id,
        slug: p.slug,
        name: p.name,
        baseUrl: p.baseUrl,
        status: "unknown",
        httpStatus: null,
        latencyMs: null,
        checkedAt: "",
        reason: "等待首轮巡检",
      })),
    };
  }

  function round(): Promise<void> {
    if (running) return inFlight ?? Promise.resolve();
    if (stopping) return Promise.resolve();
    clearTimer();

    const { enabled, targets } = resolveProbeTargets(ctx);
    if (!enabled || targets.length === 0) {
      resetInactive(enabled);
      return Promise.resolve();
    }

    primeUnknown(targets);
    running = true;
    const mine = new AbortController();
    controller = mine;

    const flight = (async () => {
      try {
        const probes = await runBounded(targets, ctx.deps.tuning.probeConcurrency, (provider) =>
          probeOne(ctx, provider, mine.signal),
        );
        if (!mine.signal.aborted && !stopping) {
          const latest = resolveProbeTargets(ctx);
          if (!latest.enabled || latest.targets.length === 0) {
            resetInactive(latest.enabled);
          } else {
            const { overall, okProviders } = computeHealthOverall(true, probes);
            const checkedAt = ctx.now().toISOString();
            state = {
              enabled: true,
              overall,
              totalProviders: probes.length,
              okProviders,
              checkedAt,
              probes,
            };
            if (baselineOverall === undefined) {
              baselineOverall = overall;
            } else if (baselineOverall !== overall) {
              const from = baselineOverall;
              baselineOverall = overall;
              await ctx.emit(undefined, HEALTH_CHANGED, {
                from,
                to: overall,
                okProviders,
                totalProviders: probes.length,
              });
            }
          }
        }
      } catch (err: unknown) {
        ctx.deps.log.error({ err }, "AI 网关后台健康巡检异常");
      } finally {
        running = false;
        inFlight = undefined;
        controller = undefined;
      }

      if (again && !stopping) {
        again = false;
        void round();
        return;
      }
      sync();
    })();
    inFlight = flight;
    return flight;
  }

  return {
    start() {
      const { enabled, targets } = resolveProbeTargets(ctx);
      if (!enabled || targets.length === 0) {
        resetInactive(enabled);
        return;
      }
      void round();
    },

    wake() {
      if (stopping) return;
      if (running) {
        again = true;
        return;
      }
      clearTimer();
      const { enabled, targets } = resolveProbeTargets(ctx);
      if (!enabled || targets.length === 0) {
        resetInactive(enabled);
        return;
      }
      void round();
    },

    runRound: () => round(),

    async whenIdle() {
      while (running) {
        const flight = inFlight;
        if (flight === undefined) return;
        await flight;
      }
    },

    async shutdown() {
      stopping = true;
      clearTimer();
      controller?.abort();
      const flight = inFlight;
      if (flight === undefined) return;
      await new Promise<void>((resolve) => {
        let waitHandle: TimerHandle | undefined;
        const done = (): void => {
          if (waitHandle !== undefined) {
            ctx.deps.timers.clear(waitHandle);
            waitHandle = undefined;
          }
          resolve();
        };
        waitHandle = ctx.deps.timers.set(done, ctx.deps.tuning.shutdownWaitMs);
        void flight.then(done, done);
      });
    },

    health: () => state,
  };
}
