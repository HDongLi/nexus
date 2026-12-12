import type { TimerHandle } from "@nexus/timers";
import { archiveEventInTx } from "./correlator.ts";
import { CASE_PHASE_TRANSITIONED, TELEMETRY_INGESTED } from "./events.ts";
import { LITERATURE_CONSUMER_NAME, type LiteratureContext } from "./shared.ts";
import { resolveEventProjectId } from "./taxonomy.ts";

/**
 * 文献馆 EventLog 升序游标单飞消费者（2026-12-10 T-0120，ADR 0008、设计 3A §4.2）：
 * 组合 eventLog.listAfter + eventLog.subscribe + @nexus/timers 定时兜底，断点持久化于 literature_cursors。
 */

export interface LiteratureConsumer {
  start(): void;
  wake(): void;
  catchUp(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createLiteratureConsumer(ctx: LiteratureContext): LiteratureConsumer {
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
        const afterId = await repo.getCursor(db, LITERATURE_CONSUMER_NAME);
        const batch = await eventLog.listAfter({ afterId, limit: tuning.batchLimit });
        if (batch.length === 0) break;

        for (const event of batch) {
          if (stopping) return;
          // 2026-12-11 T-0125：严格在 db.transaction 外部只读解析门户业务域，防单连接 PGlite 死锁与跨模块事务
          const skipSelfEvent =
            event.type === TELEMETRY_INGESTED || event.type === CASE_PHASE_TRANSITIONED;
          const preProjectId = skipSelfEvent ? null : resolveEventProjectId(event);
          const inheritedProjectDomain =
            preProjectId !== null
              ? await ctx.deps.resolveProjectBusinessDomain(preProjectId)
              : undefined;
          let phaseTransitioned = false;
          await db.transaction(async (tx) => {
            const outcome = await archiveEventInTx(ctx, tx, event, inheritedProjectDomain);
            phaseTransitioned = outcome.phaseTransitioned;
            await repo.upsertCursor(tx, LITERATURE_CONSUMER_NAME, event.id, ctx.now());
          });
          if (phaseTransitioned) {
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
        log.error({ err }, "Literature EventLog 游标归档批次失败");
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
