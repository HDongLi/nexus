import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import { parseEventPayload, type AiGatewayEventName } from "./events.ts";
import { createAiGatewayRepo, type AiGatewayRepo } from "./repo.ts";
import { createAiGatewayUsageRepo, type AiGatewayUsageRepo } from "./repo-usage.ts";
import { DEFAULT_CONFIG, type ConfigValues, type EnvLookup } from "./rules.ts";
import type { ProviderRow, RouteRow } from "./schema.ts";

/**
 * AI 网关共享上下文、依赖与默认调参（设计 P5「文件拆分」，2026-12-06）。
 * 抽在 shared.ts 避免 service.ts 与各子服务循环引用。
 */

export interface AiGatewayLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  info?(info: Record<string, unknown>, message: string): void;
}

/** 环境变量换算过来的运行上限（由 apps/api/src/config.ts 传入）。 */
export interface AiGatewayLimits {
  /** 同时在途上游中继上限（AI_GATEWAY_CONCURRENCY，缺省 4）。 */
  concurrency: number;
  /** 单次中继总超时毫秒（AI_GATEWAY_RELAY_TIMEOUT_SECONDS * 1000，缺省 600_000）。 */
  relayTimeoutMs: number;
  /** 单次 POST 中继请求体上限字节（AI_GATEWAY_MAX_BODY_MIB * 1024 * 1024，缺省 20 MiB）。 */
  maxBodyBytes: number;
  /** 用量明细保留天数（AI_GATEWAY_USAGE_RETENTION_DAYS，缺省 90）。 */
  usageRetentionDays: number;
}

export const DEFAULT_LIMITS: Readonly<AiGatewayLimits> = {
  concurrency: 4,
  relayTimeoutMs: 600_000,
  maxBodyBytes: 20 * 1024 * 1024,
  usageRetentionDays: 90,
};

/** 可在测试中微调的内部节拍与上限（与 DEFAULT_LIMITS 分离）。 */
export interface AiGatewayTuning {
  /** 中继并发等待队列上限（缺省 32，GW-38）。 */
  maxQueued: number;
  /** 后台健康巡检节拍毫秒（每轮结束后，缺省 60_000，GW-42）。 */
  probeIntervalMs: number;
  /** 后台单供应商探活超时毫秒（缺省 5_000，GW-42）。 */
  probeTimeoutMs: number;
  /** 后台巡检单轮最大并发（缺省 4，GW-42）。 */
  probeConcurrency: number;
  /** 后台探活回应体上限字节（缺省 64 KiB，GW-42）。 */
  probeMaxBytes: number;
  /** 上游模型清单拉取超时毫秒（缺省 10_000，GW-15）。 */
  discoverTimeoutMs: number;
  /** 上游模型清单拉取回应体上限字节（缺省 1 MiB，GW-15）。 */
  discoverMaxBytes: number;
  /** 路由单令牌探针超时毫秒（缺省 30_000，GW-21）。 */
  probeRouteTimeoutMs: number;
  /** 路由单令牌探针回应体上限字节（缺省 64 KiB，GW-21）。 */
  probeRouteMaxBytes: number;
  /** 非流式中继回应体上限字节（缺省 32 MiB，GW-36）。 */
  relayMaxResponseBytes: number;
  /** 应用 lastUsedAt 节流刷新间隔毫秒（缺省 60_000，GW-31）。 */
  lastUsedThrottleMs: number;
  /** 用量明细留存清扫节拍毫秒（缺省 24 小时，GW-50）。 */
  sweepIntervalMs: number;
  /** 用量明细单批删除上限行数（缺省 5000，GW-50）。 */
  sweepBatchSize: number;
  /** 关停等待在途任务封顶毫秒（缺省 2_000，GW-45）。 */
  shutdownWaitMs: number;
}

export const DEFAULT_TUNING: Readonly<AiGatewayTuning> = {
  maxQueued: 32,
  probeIntervalMs: 60_000,
  probeTimeoutMs: 5_000,
  probeConcurrency: 4,
  probeMaxBytes: 64 * 1024,
  discoverTimeoutMs: 10_000,
  discoverMaxBytes: 1024 * 1024,
  probeRouteTimeoutMs: 30_000,
  probeRouteMaxBytes: 64 * 1024,
  relayMaxResponseBytes: 32 * 1024 * 1024,
  lastUsedThrottleMs: 60_000,
  sweepIntervalMs: 24 * 60 * 60 * 1000,
  sweepBatchSize: 5_000,
  shutdownWaitMs: 2_000,
};

export interface AiGatewayDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  repo?: AiGatewayRepo;
  usageRepo?: AiGatewayUsageRepo;
  timers?: Timers;
  log?: AiGatewayLog;
  now?: () => Date;
  env?: EnvLookup;
  limits?: Partial<AiGatewayLimits>;
  tuning?: Partial<AiGatewayTuning>;
}

export interface ResolvedAiGatewayDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit">;
  repo: AiGatewayRepo;
  usageRepo: AiGatewayUsageRepo;
  timers: Timers;
  log: AiGatewayLog;
  now: () => Date;
  env: EnvLookup;
  limits: AiGatewayLimits;
  tuning: AiGatewayTuning;
}

/** 进程内只读配置/供应商/路由快照（避免热路径每次打库，事务提交后立刻刷新）。 */
export interface GatewaySnapshot {
  config: ConfigValues & { updatedAt: Date };
  providers: readonly ProviderRow[];
  routes: readonly RouteRow[];
}

export interface SnapshotStore {
  get(): GatewaySnapshot;
  reload(): Promise<GatewaySnapshot>;
}

export interface EmitMeta {
  subject?: string | undefined;
  traceId?: string | undefined;
}

export interface AiGatewayContext {
  deps: ResolvedAiGatewayDeps;
  snapshot: SnapshotStore;
  shutdownSignal: AbortSignal;
  isStopping(): boolean;
  now(): Date;
  emit(
    tx: Tx | undefined,
    type: AiGatewayEventName,
    payload: unknown,
    meta?: EmitMeta,
  ): Promise<EventRecord>;
}

export function resolveAiGatewayDeps(deps: AiGatewayDeps): ResolvedAiGatewayDeps {
  return {
    db: deps.db,
    eventLog: deps.eventLog,
    repo: deps.repo ?? createAiGatewayRepo(),
    usageRepo: deps.usageRepo ?? createAiGatewayUsageRepo(),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    env: deps.env ?? ((name) => process.env[name]),
    limits: { ...DEFAULT_LIMITS, ...deps.limits },
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

export function createSnapshotStore(deps: ResolvedAiGatewayDeps): SnapshotStore {
  let current: GatewaySnapshot = {
    config: { ...DEFAULT_CONFIG, updatedAt: deps.now() },
    providers: [],
    routes: [],
  };
  return {
    get: () => current,
    async reload() {
      const [configRow, providers, routes] = await Promise.all([
        deps.repo.readConfig(deps.db),
        deps.repo.listProviders(deps.db),
        deps.repo.listRoutes(deps.db),
      ]);
      current = {
        config:
          configRow === undefined
            ? { ...DEFAULT_CONFIG, updatedAt: deps.now() }
            : {
                enabled: configRow.enabled,
                defaultProviderId: configRow.defaultProviderId,
                defaultCapability: configRow.defaultCapability,
                strictModels: configRow.strictModels,
                updatedAt: configRow.updatedAt,
              },
        providers,
        routes,
      };
      return current;
    },
  };
}

export function createAiGatewayContext(
  deps: ResolvedAiGatewayDeps,
  snapshot: SnapshotStore,
  shutdown: { signal: AbortSignal; isStopping: () => boolean },
): AiGatewayContext {
  return {
    deps,
    snapshot,
    shutdownSignal: shutdown.signal,
    isStopping: shutdown.isStopping,
    now: deps.now,
    async emit(tx, type, payload, meta) {
      const validated = parseEventPayload(type, payload);
      return deps.eventLog.emit(
        {
          type,
          source: "ai-gateway",
          payload: validated,
          occurredAt: deps.now().toISOString(),
          ...(meta?.subject === undefined ? {} : { subject: meta.subject }),
          ...(meta?.traceId === undefined ? {} : { traceId: meta.traceId }),
        },
        tx,
      );
    },
  };
}
