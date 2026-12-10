import type { UptimeMonitorItemShape, UptimeStatusShape, UptimeSummaryShape } from "./schemas.ts";
import type { UptimeMonitorAdapter } from "./uptime-monitor.ts";

/**
 * 外部存活监控内存单飞合并、新鲜期 TTL 缓存、降级窗缓存与 3 秒强制刷新冷却（规格 DR-16；设计 P6 §3.3）。
 * 零后台定时器：仅在管理员打开页面或手动刷新时按需拉取。
 */

export interface UptimeCacheOptions {
  adapter: UptimeMonitorAdapter;
  cacheTtlMs?: number | undefined;
  staleTtlMs?: number | undefined;
  refreshCooldownMs?: number | undefined;
  now?: (() => Date) | undefined;
}

export interface UptimeCache {
  getStatus(refresh?: boolean): Promise<UptimeStatusShape>;
  shutdown(): Promise<void>;
}

interface CacheEntry {
  fetchedAt: string;
  fetchedAtMs: number;
  summary: UptimeSummaryShape;
  monitors: UptimeMonitorItemShape[];
  lastState: "ok" | "degraded";
  lastReason: string;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_STALE_TTL_MS = 300_000;
const DEFAULT_REFRESH_COOLDOWN_MS = 3_000;

const EMPTY_SUMMARY: UptimeSummaryShape = { total: 0, up: 0, down: 0, degraded: 0 };
const DEGRADED_REASON = "监控服务暂时不可达，当前显示最近一次缓存结果";
const UNAVAILABLE_REASON = "监控服务暂不可达或请求超时";

export function createUptimeCache(options: UptimeCacheOptions): UptimeCache {
  const { adapter } = options;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? DEFAULT_REFRESH_COOLDOWN_MS;
  const now = options.now ?? ((): Date => new Date());

  let cache: CacheEntry | null = null;
  let lastForcedRefreshMs = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<UptimeStatusShape> | null = null;
  let activeController: AbortController | null = null;

  function cachedReply(
    entry: CacheEntry,
    state: "ok" | "degraded",
    reason: string,
  ): UptimeStatusShape {
    return {
      provider: adapter.provider,
      state,
      cached: true,
      fetchedAt: entry.fetchedAt,
      summary: entry.summary,
      monitors: entry.monitors,
      reason,
    };
  }

  function unavailableReply(): UptimeStatusShape {
    return {
      provider: adapter.provider,
      state: "unavailable",
      cached: false,
      fetchedAt: "",
      summary: { ...EMPTY_SUMMARY },
      monitors: [],
      reason: UNAVAILABLE_REASON,
    };
  }

  function startFetch(): Promise<UptimeStatusShape> {
    if (inFlight !== null) return inFlight;
    const controller = new AbortController();
    activeController = controller;
    const promise = (async (): Promise<UptimeStatusShape> => {
      try {
        const snapshot = await adapter.fetch(controller.signal);
        const at = now();
        const entry: CacheEntry = {
          fetchedAt: at.toISOString(),
          fetchedAtMs: at.getTime(),
          summary: snapshot.summary,
          monitors: snapshot.monitors,
          lastState: "ok",
          lastReason: "",
        };
        cache = entry;
        return {
          provider: adapter.provider,
          state: "ok",
          cached: false,
          fetchedAt: entry.fetchedAt,
          summary: entry.summary,
          monitors: entry.monitors,
          reason: "",
        };
      } catch {
        const nowMs = now().getTime();
        if (cache !== null && nowMs - cache.fetchedAtMs <= staleTtlMs) {
          cache = { ...cache, lastState: "degraded", lastReason: DEGRADED_REASON };
          return cachedReply(cache, "degraded", DEGRADED_REASON);
        }
        // 2026-12-10 审查 DR-16 修复：超 300s 降级上限探活失败必须失效旧缓存，防止 3s 冷却窗吐过期快照。
        cache = null;
        return unavailableReply();
      }
    })().finally(() => {
      if (inFlight === promise) inFlight = null;
      if (activeController === controller) activeController = null;
    });
    inFlight = promise;
    return promise;
  }

  return {
    async getStatus(refresh = false): Promise<UptimeStatusShape> {
      const nowMs = now().getTime();
      if (cache !== null && nowMs - cache.fetchedAtMs > staleTtlMs) {
        cache = null;
      }
      if (!refresh && cache !== null && nowMs - cache.fetchedAtMs < cacheTtlMs) {
        return cachedReply(cache, cache.lastState, cache.lastReason);
      }
      if (refresh && cache !== null && nowMs - lastForcedRefreshMs < refreshCooldownMs) {
        return cachedReply(cache, cache.lastState, cache.lastReason);
      }
      if (refresh) lastForcedRefreshMs = nowMs;
      return startFetch();
    },

    async shutdown(): Promise<void> {
      activeController?.abort();
      const pending = inFlight;
      if (pending !== null) {
        await pending.catch(() => undefined);
      }
      cache = null;
      lastForcedRefreshMs = Number.NEGATIVE_INFINITY;
    },
  };
}
