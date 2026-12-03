import type { MessageInspected } from "@nexus/sessions";
import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import {
  createConfigStore,
  createSerialQueue,
  loadAtBoot,
  updateConfig,
  type ConfigStore,
} from "./config.ts";
import { createGate } from "./gate.ts";
import { createProber, type Prober } from "./prober.ts";
import { readStatus } from "./status.ts";
import { runSelftest } from "./selftest.ts";
import { createInspectionContext, resolveInspectionDeps, type InspectionDeps } from "./shared.ts";
import type {
  ConfigPatch,
  InspectionConfigShape,
  InspectionStatusShape,
  SelftestShape,
} from "./schemas.ts";
import { createReviewer, type Reviewer } from "./reviewer.ts";

/**
 * 门面，只做分派（设计 12「文件怎么分」的 service.ts，2026-12-03 T-0095）：路由处理函数、组合根、会话模块的回调都只认它。
 * 业务在各用例文件；定时器在 prober.ts、reviewer.ts 和出站客户端里。这一行到 300 行是上限，超了就拆，不调限额。
 *
 * 这个模块不是后台服务：没有线程、没有子进程。真正常驻的只有探活那一只定时器（模型层配齐了才约）；
 * 每一只定时器都登记在本文件登记处，关停时逐个清掉（铁律 15）。
 */

export interface InspectionService {
  /** 状态（规格 IN-15）：只读库和进程里的状态，不探、不发请求。 */
  status(): Promise<InspectionStatusShape>;
  /** 改配置（规格 IN-11 到 IN-14）：一个事务，配置和事件同成同败；什么都没变也 200。管理员那一道由访问闸拦在前面。 */
  updateConfig(
    actorId: string,
    patch: ConfigPatch,
    traceId: string | undefined,
  ): Promise<InspectionConfigShape>;
  /** 自检（规格 IN-18 到 IN-20）：不写库，发一条事件；不通过不是请求失败。 */
  selftest(actorId: string, traceId: string | undefined): Promise<SelftestShape>;
  /** 一条消息落了轨迹之后叫一声（规格 IN-22 到 IN-26）：不等待、不抛。 */
  review(input: MessageInspected): void;
  /** 启动：补配置行、装快照、叫醒第一轮探活（不等它跑完）。排在听端口之前。 */
  start(): Promise<void>;
  /** 关停（规格 IN-27、IN-35）：排着的丢掉、在途的中止、清定时器，至多等 2 秒。之后 review 一来就回、探活不再约。 */
  shutdown(): Promise<void>;
  /** 没有在途的探活和问答时兑现。测试用它等，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 给测试和排障看的一眼：空闲（没有在途、没有排队）、在问几条、排着几条、关停中；还挂着几只定时器。 */
  state(): {
    stopping: boolean;
    probing: boolean;
    scheduled: boolean;
    inFlight: number;
    queued: number;
    pendingTimers: number;
  };
}

/** 定时器的登记处：每一只都记下句柄，关停时逐个清掉，查得到还挂着几只。 */
function createTimerRegistry(inner: Timers): {
  timers: Timers;
  pending(): number;
  clearAll(): void;
} {
  const live = new Set<TimerHandle>();
  return {
    timers: {
      set(callback, delayMs) {
        // 定时器自己到点时从登记处摘掉：登记处里只有还挂着的。
        const handle = inner.set(() => {
          live.delete(handle);
          callback();
        }, delayMs);
        live.add(handle);
        return handle;
      },
      clear(handle) {
        live.delete(handle);
        inner.clear(handle);
      },
    },
    pending: () => live.size,
    clearAll() {
      for (const handle of live) inner.clear(handle);
      live.clear();
    },
  };
}

export function createInspectionService(input: InspectionDeps): {
  service: InspectionService;
  /** 交给会话模块和队列模块的检查件：闸包着规则层。 */
  inspect: ReturnType<typeof createGate>;
} {
  const registry = createTimerRegistry(input.timers ?? createRealTimers());
  const deps = { ...resolveInspectionDeps(input), timers: registry.timers };
  const ctx = createInspectionContext(deps);
  const store: ConfigStore = createConfigStore();
  const inspect = createGate(store.get);
  const prober: Prober = createProber({
    now: deps.now,
    timers: deps.timers,
    log: deps.log,
    credential: deps.credential,
    probeIntervalMs: deps.tuning.probeIntervalMs,
    probeTimeoutMs: deps.tuning.probeTimeoutMs,
    replyMaxBytes: deps.tuning.replyMaxBytes,
    shutdownWaitMs: deps.tuning.shutdownWaitMs,
    config: () => {
      const config = store.get();
      return { modelEnabled: config.modelEnabled, url: config.url };
    },
  });
  const reviewer: Reviewer = createReviewer({
    now: deps.now,
    timers: deps.timers,
    log: deps.log,
    sessions: deps.sessions,
    credential: deps.credential,
    tuning: {
      maxInFlight: deps.tuning.maxInFlight,
      maxQueued: deps.tuning.maxQueued,
      reviewMaxCodepoints: deps.tuning.reviewMaxCodepoints,
      replyMaxBytes: deps.tuning.replyMaxBytes,
      shutdownWaitMs: deps.tuning.shutdownWaitMs,
      unansweredEventMs: deps.tuning.unansweredEventMs,
      dropWarnMs: deps.tuning.dropWarnMs,
    },
    config: store.get,
    model: () => prober.state().model,
    emit: (type, payload, traceId) => ctx.emit(undefined, type, payload, traceId),
  });
  const updates = createSerialQueue();
  let stopping = false;

  return {
    inspect,
    service: {
      status: () =>
        readStatus(ctx, {
          config: store.get(),
          credentialSet: deps.credential !== undefined,
          probe: prober.state(),
          lastUnanswered: reviewer.state().lastUnanswered,
        }),
      updateConfig: (actorId, patch, traceId) =>
        updates(async () => {
          const outcome = await updateConfig(ctx, store, actorId, patch, traceId);
          // 管理员改了模型层的开关或地址（事务提交之后）立刻叫醒一轮；只改阈值、超时、闸不叫醒。
          if (outcome.changes?.modelEnabled !== undefined || outcome.changes?.url !== undefined) {
            prober.wake();
          }
          return outcome.config;
        }),
      selftest: (actorId, traceId) => runSelftest(ctx, store.get().enabled, actorId, traceId),
      review: (input) => reviewer.review(input),
      async start() {
        await loadAtBoot(ctx, store);
        prober.start();
      },
      async shutdown() {
        if (stopping) return;
        stopping = true;
        // 先收问一次的（它可能正要写会话模块的轨迹），再收探活，最后清登记处里剩下的定时器。
        await reviewer.shutdown();
        await prober.shutdown();
        registry.clearAll();
      },
      async whenIdle() {
        await reviewer.whenIdle();
        await prober.whenIdle();
      },
      state: () => {
        const probe = prober.state();
        const review = reviewer.state();
        return {
          stopping: stopping || probe.stopping || review.stopping,
          probing: probe.running,
          scheduled: probe.scheduled,
          inFlight: review.inFlight,
          queued: review.queued,
          pendingTimers: registry.pending(),
        };
      },
    },
  };
}
