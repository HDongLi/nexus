import { expireStalker, type StalkerBallHolder, type StalkerBallKind } from "@nexus/stalker";
import type { TimerHandle } from "@nexus/timers";
import { ITEM_OVERDUE } from "./events.ts";
import { rowToGuardTuple } from "./schemas.ts";
import type { StalkerContext } from "./shared.ts";

/**
 * 死线违约时钟算子扫描循环（2026-12-10 T-0120，设计 3A §3.3）：
 * 定时扫描 deadline_at <= now 的未结在途项，经 @nexus/stalker clock 切片校验后执行原子 CAS 更新，
 * 永久锁死 breached_at 与违约性质 breach_kind（未立约超时 / 立约后违约），写 stalker_steps(direction='clock') 并同事务发射 stalker.item.overdue，
 * 事务提交后调 eventLog.notify()。
 */

export interface OverdueScanner {
  start(): void;
  scanNow(): Promise<number>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

function resolveExpiredBall(
  projectId: string | null,
  currentKind: StalkerBallKind,
  currentTargetId: string | null,
): StalkerBallHolder {
  if (currentKind === "system_admin" || projectId === null) {
    return {
      kind: "system_admin",
      targetId: null,
      label: "超期违约，待系统管理员救援或收口",
    };
  }
  if (currentKind === "submitter") {
    return {
      kind: "submitter",
      targetId: currentTargetId,
      label: "超期违约，待提交人答复或管理员收口",
    };
  }
  return {
    kind: "project_admin",
    targetId: projectId,
    label: "超期违约，待工程管理员救援派令或收口",
  };
}

export function createOverdueScanner(ctx: StalkerContext): OverdueScanner {
  const { db, repo, eventLog, timers, tuning, log } = ctx.deps;
  let running = false;
  let stopping = false;
  let timer: TimerHandle | undefined;
  let inFlight: Promise<number> | null = null;

  async function runScan(): Promise<number> {
    if (stopping) return 0;
    const now = ctx.now();
    const nowIso = now.toISOString();
    const dueItems = await repo.findDueForOverdueScan(db, now, tuning.batchLimit);
    let expiredCount = 0;

    for (const item of dueItems) {
      if (stopping || item.deadlineAt === null) break;
      const tuple = rowToGuardTuple(item);
      const nextBall = resolveExpiredBall(
        item.projectId,
        item.ballKind as StalkerBallKind,
        item.ballTargetId,
      );
      const res = expireStalker(tuple, nowIso, nextBall);
      if (!res.ok) continue;

      const stepKey = `overdue:${item.id}:${item.deadlineAt.toISOString()}:${String(item.hopCount)}`;
      const breachedAtIso = res.next.breachedAt ?? nowIso;
      // 2026-12-12 T-0135：违约性质由协议包按 hasPledged 推出；落库用 coalesce，已锁的不改写
      const breachKind = res.next.breachKind ?? "unaccepted_timeout";
      const overdueMs = Math.max(0, now.getTime() - item.deadlineAt.getTime());

      const won = await db.transaction(async (tx) => {
        if ((await repo.findStepByIdempotencyKey(tx, stepKey)) !== undefined) {
          return false;
        }
        const updated = await repo.casExpireItem(tx, item.id, item.matrixState, {
          ballKind: res.next.ballWith.kind,
          ballTargetId: res.next.ballWith.targetId,
          ballLabel: res.next.ballWith.label,
          expectedNext: res.expectedNext,
          breachedAt: new Date(breachedAtIso),
          breachKind,
          updatedAt: now,
        });
        if (updated === undefined) return false;

        await repo.insertStep(tx, {
          itemId: item.id,
          projectId: item.projectId,
          eventId: null,
          idempotencyKey: stepKey,
          fromState: tuple.state,
          toState: "expired",
          direction: "clock",
          fromStatus: item.status,
          toStatus: "expired",
          ballKind: res.next.ballWith.kind,
          ballLabel: res.next.ballWith.label,
          queryStreak: res.next.queryStreak,
          hopCount: res.next.hopCount,
          summary: "步骤超过死线未响应，时钟算子触发超期违约吹哨",
          actorId: null,
          occurredAt: now,
        });

        await ctx.emit(
          tx,
          ITEM_OVERDUE,
          {
            itemId: item.id,
            correlationKey: item.correlationKey,
            projectId: item.projectId,
            fromState: tuple.state,
            ballKind: res.next.ballWith.kind,
            deadlineAt: item.deadlineAt!.toISOString(),
            breachedAt: (updated.breachedAt ?? new Date(breachedAtIso)).toISOString(),
            breachKind: updated.breachKind ?? breachKind,
            overdueMs,
          },
          { subject: item.id, occurredAt: nowIso },
        );
        return true;
      });

      if (won) {
        expiredCount += 1;
        eventLog.notify();
      }
    }

    return expiredCount;
  }

  function triggerScan(): Promise<number> {
    if (stopping) return inFlight ?? Promise.resolve(0);
    if (inFlight !== null) return inFlight;
    inFlight = runScan()
      .catch((err: unknown) => {
        log.error({ err }, "Stalker 死线违约扫描批次失败");
        return 0;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function scheduleNext(): void {
    if (!running || stopping) return;
    timer = timers.set(() => {
      timer = undefined;
      void triggerScan().finally(() => {
        scheduleNext();
      });
    }, tuning.overdueScanMs);
  }

  return {
    start() {
      if (running || stopping) return;
      running = true;
      scheduleNext();
    },

    scanNow() {
      return triggerScan();
    },

    async whenIdle() {
      if (inFlight !== null) await inFlight;
    },

    async shutdown() {
      stopping = true;
      running = false;
      if (timer !== undefined) {
        timers.clear(timer);
        timer = undefined;
      }
      if (inFlight !== null) {
        await inFlight;
      }
    },
  };
}
