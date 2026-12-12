import type { TimerHandle } from "@nexus/timers";
import { planOntologyProjection } from "./projector-rules.ts";
import { ONTOLOGY_CONSUMER_NAME, type ResolvedOntologyDeps } from "./shared.ts";

/**
 * 客观语义本体 EventLog 升序游标单飞投影器（2026-12-12 T-0134，ADR 0008、设计 §2.2.2）：
 * 组合 eventLog.listAfter + eventLog.subscribe + @nexus/timers 定时兜底轮询，
 * 自跳过 ontology.* 事件，每条事件与 ontology_cursors 断点在同一数据库事务内幂等落定。
 */

export interface OntologyProjector {
  start(): void;
  wake(): void;
  catchUp(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createOntologyProjector(deps: ResolvedOntologyDeps): OntologyProjector {
  const { db, repo, eventLog, timers, tuning, log, now } = deps;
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
        const afterId = await repo.getCursor(db, ONTOLOGY_CONSUMER_NAME);
        const batch = await eventLog.listAfter({ afterId, limit: tuning.batchLimit });
        if (batch.length === 0) break;

        for (const event of batch) {
          if (stopping) return;
          const plan = planOntologyProjection(event);
          await db.transaction(async (tx) => {
            if (!plan.skipped) {
              await repo.applyProjectionPlan(tx, event, plan, now());
            }
            await repo.upsertCursor(tx, ONTOLOGY_CONSUMER_NAME, event.id, now());
          });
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
        log.error({ err }, "客观语义本体 EventLog 游标投影批次失败");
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
