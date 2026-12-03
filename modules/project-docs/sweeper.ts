import type { TimerHandle, Timers } from "@nexus/timers";
import { uploadReasons } from "./sentences.ts";
import type { ProjectDocsContext, ProjectDocsLog } from "./shared.ts";

/**
 * 清扫（规格 PD-39、PD-40；设计 10「清扫」，2026-12-03 T-0091）。它不是线程，是一个定时器（同服务器模块的验活）：
 * 每轮结束后 60 分钟约下一轮，启动时跑一轮，一轮不叠着自己；不在任何请求的路上。
 * 定时器只经构造参数 timers 设与清，句柄记在这里；真实现每个都 unref；关停先清定时器、等在跑的那一轮至多 shutdownWaitMs。
 * 不借服务器模块的 createKeepalive（设计 10「模块边界」）：为一个定时器让本模块依赖服务器模块，读起来像两件事没分家。
 *
 * 两条规则都是带条件的一句 SQL，不先查后写；清扫不发事件；出错只记错误日志，下一轮照跑。
 */

export interface Sweeper {
  /** 跑一轮：和在跑的那一轮互斥。测试直接调（拨表后「拨一轮」）。 */
  sweepNow(): Promise<void>;
  /** 确保约着下一轮（已经约着的不动节拍）。启动序列在 sweepNow 之后调它，幂等。 */
  start(): void;
  /** 没有在跑的一轮时兑现。测试用它等一轮跑完，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：清定时器、等在跑的那一轮至多 shutdownWaitMs，不改任何记录的状态。 */
  shutdown(): Promise<void>;
  state(): { scheduled: boolean; running: boolean };
}

export function createSweeper(deps: {
  sweep(): Promise<{ idleFailed: number; deleted: number }>;
  timers: Timers;
  intervalMs: number;
  shutdownWaitMs: number;
  log: ProjectDocsLog;
}): Sweeper {
  let running = false;
  let stopping = false;
  /** 登记着的定时器句柄：下一轮的。 */
  let timer: TimerHandle | undefined;
  /** 在跑的那一轮（关停时等它）。 */
  let inFlight: Promise<void> | undefined;

  const schedule = (): void => {
    if (stopping || timer !== undefined) return;
    timer = deps.timers.set(() => {
      timer = undefined;
      void run();
    }, deps.intervalMs);
  };

  function run(): Promise<void> {
    // 在跑：不叠一轮，等的是同一轮。
    if (running) return inFlight ?? Promise.resolve();
    if (stopping) return Promise.resolve();
    running = true;
    const flight = (async () => {
      try {
        const result = await deps.sweep();
        if (result.idleFailed > 0 || result.deleted > 0) {
          deps.log.warn(result, "工程文档的清扫改了上传记录");
        }
      } catch (err) {
        // 清扫不因为异常停摆（规格 PD-39）：下一轮照跑。
        deps.log.error({ err }, "这一轮工程文档清扫没有跑完");
      } finally {
        running = false;
        inFlight = undefined;
      }
      // 每一轮结束后才约下一轮。
      schedule();
    })();
    inFlight = flight;
    return flight;
  }

  return {
    sweepNow: () => run(),
    start: () => schedule(),
    async whenIdle() {
      while (running) {
        const flight = inFlight;
        if (flight === undefined) return;
        await flight;
      }
    },
    async shutdown() {
      stopping = true;
      if (timer !== undefined) {
        deps.timers.clear(timer);
        timer = undefined;
      }
      const flight = inFlight;
      if (flight === undefined) return;
      // 等待用的定时器也登记：到点或那一轮跑完，两头都把它清掉，关停后定时器队列是空的。
      await new Promise<void>((resolve) => {
        let handle: TimerHandle | undefined;
        const done = (): void => {
          if (handle !== undefined) deps.timers.clear(handle);
          resolve();
        };
        handle = deps.timers.set(done, deps.shutdownWaitMs);
        void flight.then(done, done);
      });
    },
    state: () => ({ scheduled: timer !== undefined, running }),
  };
}

/** 一轮的两句（规格 PD-39、PD-40）：没动静的上传置失败（盘上的半截留着）；收场满 TTL 的记录删行。 */
export async function sweepRound(
  ctx: ProjectDocsContext,
): Promise<{ idleFailed: number; deleted: number }> {
  const { db, repo, tuning } = ctx.deps;
  const now = ctx.now();
  const idleFailed = await repo.failIdle(
    db,
    new Date(now.getTime() - tuning.uploadIdleMs),
    uploadReasons.idle,
    now,
  );
  const deleted = await repo.deleteSettledBefore(db, new Date(now.getTime() - tuning.recordTtlMs));
  return { idleFailed, deleted };
}
