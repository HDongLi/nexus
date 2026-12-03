import type { TimerHandle } from "@nexus/timers";
import { removeJobDir, removeSessionDir } from "./staging.ts";
import type { DataJobsContext } from "./shared.ts";

/**
 * 清扫（设计 09「清扫」，2026-12-03 T-0089；规格 DJ-21、DJ-34、DJ-57）。一个对象，一轮是 sweepNow()：
 *   过期的分片会话      last_active_at 距今满 12 小时（用记下的时刻，不看目录的修改时刻）→ 删目录、删行
 *   收场满 24 小时的工单 finished_at 距今满 24 小时 → 删行、删 <暂存根>/jobs/<编号>/
 *   收场的条数          已收场的大于 keep → 按序号从旧的删起删到 keep，删行、删目录
 * 每轮结束才约下一轮（60 分钟），启动时跑一轮；定时器经构造参数 timers 设与清、句柄记在这里、真实现 unref、关停清。
 * 不在任何请求的路上（开新会话时顺带的只清过期会话那一句）。删记录不发事件（规格的六个里没有它）。
 * 暂存盘上「没有行的目录」的孤儿不在这里清（设计 09 的遗留）。
 */

export interface SweepReport {
  /** 清掉的过期会话数。 */
  sessions: number;
  /** 清掉的工单数（两行合计）。 */
  jobs: number;
}

/** 只清过期的分片会话：开新会话时顺带（规格 DJ-12、DJ-21）。 */
export async function sweepSessions(ctx: DataJobsContext): Promise<number> {
  const { db, repo, stagingRoot, tuning } = ctx.deps;
  const cutoff = new Date(ctx.now().getTime() - tuning.sessionIdleMs);
  const rows = await repo.listSessionsIdleSince(db, cutoff);
  for (const row of rows) {
    await repo.deleteSession(db, row.id);
    await removeSessionDir(stagingRoot, row.id);
  }
  return rows.length;
}

/** 一轮的三样。 */
export async function sweepNow(ctx: DataJobsContext): Promise<SweepReport> {
  const { db, repo, stagingRoot, tuning } = ctx.deps;
  const sessions = await sweepSessions(ctx);
  let jobs = 0;
  const expired = await repo.listSettledBefore(
    db,
    new Date(ctx.now().getTime() - tuning.settledTtlMs),
  );
  if (expired.length > 0) {
    await db.transaction((tx) =>
      repo.deleteByIds(
        tx,
        expired.map((row) => row.id),
      ),
    );
    for (const row of expired) await removeJobDir(stagingRoot, row.id);
    jobs += expired.length;
  }
  const beyond = await repo.deleteSettledBeyond(db, tuning.settledKeep);
  for (const id of beyond) await removeJobDir(stagingRoot, id);
  jobs += beyond.length;
  return { sessions, jobs };
}

export interface Sweeper {
  /** 跑一轮：三样都清，回清掉了几条。和在跑的那一轮互斥（在跑时等同一轮）。测试直接调。 */
  sweepNow(): Promise<SweepReport>;
  /** 启动后跑第一轮（回它的报表），然后每轮结束约下一轮。 */
  start(): Promise<SweepReport>;
  /** 没有在跑的一轮时兑现。 */
  whenIdle(): Promise<void>;
  /** 关停：清定时器，等在跑的那一轮收手（它不改任何状态）。之后不再约。 */
  shutdown(): Promise<void>;
  state(): { scheduled: boolean; running: boolean };
}

export function createSweeper(ctx: DataJobsContext): Sweeper {
  const timers = ctx.deps.timers;
  const intervalMs = ctx.deps.tuning.sweepIntervalMs;
  const shutdownWaitMs = ctx.deps.tuning.shutdownWaitMs;
  let running = false;
  let stopping = false;
  let timer: TimerHandle | undefined;
  let inFlight: Promise<SweepReport> | undefined;

  function schedule(): void {
    if (stopping || timer !== undefined) return;
    timer = timers.set(() => {
      timer = undefined;
      void round();
    }, intervalMs);
  }

  function round(): Promise<SweepReport> {
    // 在跑：不叠一轮，等的是同一轮。
    if (running) return inFlight ?? Promise.resolve({ sessions: 0, jobs: 0 });
    if (stopping) return Promise.resolve({ sessions: 0, jobs: 0 });
    running = true;
    const flight = (async () => {
      try {
        return await sweepNow(ctx);
      } catch (err: unknown) {
        // 清扫不因为异常停摆：这一轮没清完的留给下一轮。
        ctx.deps.log.error({ err }, "这一轮清扫没有跑完");
        return { sessions: 0, jobs: 0 };
      } finally {
        running = false;
        inFlight = undefined;
      }
    })();
    inFlight = flight;
    // 每一轮结束后才约下一轮（不等它，约的是 60 分钟之后的事）。
    void flight.then(schedule, schedule);
    return flight;
  }

  return {
    sweepNow: () => round(),
    start: () => round(),
    whenIdle: async () => {
      while (running) {
        const flight = inFlight;
        if (flight === undefined) return;
        await flight;
      }
    },
    async shutdown() {
      stopping = true;
      if (timer !== undefined) {
        timers.clear(timer);
        timer = undefined;
      }
      const flight = inFlight;
      if (flight === undefined) return;
      await new Promise<void>((resolve) => {
        let handle: TimerHandle | undefined;
        const done = (): void => {
          if (handle !== undefined) timers.clear(handle);
          resolve();
        };
        handle = timers.set(done, shutdownWaitMs);
        void flight.then(done, done);
      });
    },
    state: () => ({ scheduled: timer !== undefined, running }),
  };
}
