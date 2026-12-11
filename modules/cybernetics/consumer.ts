import type { TimerHandle } from "@nexus/timers";
import { dispatchCyberneticsEvent } from "./dispatcher.ts";
import { CYBERNETICS_CONSUMER_NAME, type CyberneticsContext } from "./shared.ts";

/**
 * 控制芯核 EventLog 升序游标单飞消费者（2026-12-10 T-0121，ADR 0008、设计 3B §4.1..§4.3）：
 * 组合 eventLog.listAfter + eventLog.subscribe + @nexus/timers 定时轮询兜底，
 * 断点持久化于 cybernetics_cursors，关停时清干净订阅与定时器并等待在途批次收尾。
 */

export interface CyberneticsConsumer {
  start(): void;
  wake(): void;
  catchUp(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createCyberneticsConsumer(ctx: CyberneticsContext): CyberneticsConsumer {
  const { db, repo, eventLog, timers, tuning, log } = ctx.deps;
  let running = false;
  let stopping = false;
  let rerunNeeded = false;
  let inFlight: Promise<void> | null = null;
  let pollTimer: TimerHandle | undefined;
  let unsubscribe: (() => void) | undefined;

  async function drainLoop(): Promise<void> {
    do {
      rerunNeeded = false;
      for (;;) {
        if (stopping) return;
        const afterId = await repo.getCursor(db, CYBERNETICS_CONSUMER_NAME);
        const batch = await eventLog.listAfter({ afterId, limit: tuning.batchLimit });
        if (batch.length === 0) break;

        for (const event of batch) {
          if (stopping) return;
          const emitted = await dispatchCyberneticsEvent(ctx, event);
          if (emitted) {
            eventLog.notify();
          }
        }
        if (batch.length < tuning.batchLimit) break;
      }
    } while (rerunNeeded && !stopping);
  }

  function triggerCatchUp(): Promise<void> {
    if (stopping) return inFlight ?? Promise.resolve();
    if (inFlight !== null) {
      rerunNeeded = true;
      return inFlight;
    }
    inFlight = drainLoop()
      .catch((err: unknown) => {
        log.error({ err }, "Cybernetics EventLog 游标消费批次失败");
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function scheduleNextPoll(): void {
    if (!running || stopping) return;
    pollTimer = timers.set(() => {
      pollTimer = undefined;
      void repo.pruneExpiredCooldowns(db, ctx.now()).catch(() => undefined);
      void triggerCatchUp().finally(() => {
        scheduleNextPoll();
      });
    }, tuning.pollIntervalMs);
  }

  return {
    start() {
      if (running || stopping) return;
      running = true;
      unsubscribe = eventLog.subscribe(() => {
        void triggerCatchUp();
      });
      void triggerCatchUp();
      scheduleNextPoll();
    },

    wake() {
      void triggerCatchUp();
    },

    catchUp() {
      return triggerCatchUp();
    },

    async whenIdle() {
      if (inFlight !== null) await inFlight;
    },

    async shutdown() {
      stopping = true;
      running = false;
      if (unsubscribe !== undefined) {
        unsubscribe();
        unsubscribe = undefined;
      }
      if (pollTimer !== undefined) {
        timers.clear(pollTimer);
        pollTimer = undefined;
      }
      if (inFlight !== null) {
        await inFlight;
      }
    },
  };
}
