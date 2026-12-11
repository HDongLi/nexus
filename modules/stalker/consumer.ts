import type { TimerHandle } from "@nexus/timers";
import { projectEventInTx } from "./projector.ts";
import { STALKER_CONSUMER_NAME, type StalkerContext } from "./shared.ts";

/**
 * EventLog 升序游标单飞消费者（2026-12-10 T-0120，ADR 0008、设计 3A §3.2）：
 * 组合 eventLog.listAfter + eventLog.subscribe + @nexus/timers 定时轮询兜底，
 * 跳过自身 stalker.* 事件，断点持久化于 stalker_cursors。
 */

export interface StalkerConsumer {
  start(): void;
  wake(): void;
  catchUp(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createStalkerConsumer(ctx: StalkerContext): StalkerConsumer {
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
        const afterId = await repo.getCursor(db, STALKER_CONSUMER_NAME);
        const batch = await eventLog.listAfter({ afterId, limit: tuning.batchLimit });
        if (batch.length === 0) break;

        for (const event of batch) {
          if (stopping) return;
          let emitted = false;
          await db.transaction(async (tx) => {
            emitted = await projectEventInTx(ctx, tx, event);
            await repo.upsertCursor(tx, STALKER_CONSUMER_NAME, event.id, ctx.now());
          });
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
        log.error({ err }, "Stalker EventLog 游标消费批次失败");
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
