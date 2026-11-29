import type { TimerHandle, Timers } from "@nexus/sessions";
import { randomUUID } from "node:crypto";
import type { ServersLog } from "./shared.ts";

/**
 * 验活（规格 RL-21；设计 06a「验活」）。它不是线程，是一个定时器（同队列的派发器）：
 * 两个条件都真（平台配了部署钥匙、有配了档案的服务器）才约；每轮结束后 180 秒约下一轮，一轮不会叠着自己；
 * 启动后的第一轮也在 180 秒之后，不抢启动。定时器只经构造参数 timers 设与清，句柄记在这里；
 * 真实现每个都 unref；关停先清定时器、再中止在跑的那一轮、至多等 shutdownWaitMs，不改任何服务器的状态。
 *
 * 「探一台、记一次」的活是构造参数 runRound（骨架在 reachability.ts）：这里只管定时器、互斥、重估、关停。
 */

export interface Keepalive {
  /** 跑一轮：逐台探，一台出错只影响这一台。和在跑的那一轮互斥。测试直接调。 */
  runRound(): Promise<void>;
  /**
   * 重估「要不要约定时器」：该约而没约就约，不该约而约着就清；已经约着的不动节拍。
   * 一轮在跑时什么都不做，轮末那一次补上。
   */
  sync(): Promise<void>;
  /** 没有在跑的一轮时兑现。测试用它等一轮跑完，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：清定时器、中止在跑的那一轮、至多等 shutdownWaitMs，不改任何服务器的状态。 */
  shutdown(): Promise<void>;
  state(): { scheduled: boolean; running: boolean };
}

/** 一轮的上下文：关停时中止用的信号，和进这一轮每条日志的随机编号。 */
export interface KeepaliveRound {
  signal: AbortSignal;
  roundId: string;
}

export interface KeepaliveDeps {
  runRound(round: KeepaliveRound): Promise<void>;
  /** 两个条件：平台配了部署钥匙，且有配了档案的服务器（设计 06a 裁决第 9 题）。 */
  shouldRun(): Promise<boolean>;
  timers: Timers;
  keepaliveMs: number;
  shutdownWaitMs: number;
  log: ServersLog;
}

export function createKeepalive(deps: KeepaliveDeps): Keepalive {
  let running = false;
  let stopping = false;
  /** 登记着的定时器句柄：下一轮的。 */
  let timer: TimerHandle | undefined;
  /** 在跑的那一轮（关停时中止它、等它）。 */
  let inFlight: Promise<void> | undefined;
  let controller: AbortController | undefined;

  async function sync(): Promise<void> {
    if (stopping || running) return;
    let should = false;
    try {
      should = await deps.shouldRun();
    } catch (err) {
      // 读不出来就按原先的认识留着：宁可多醒一回，不可悄悄停下（同队列派发器的口径）。
      deps.log.error({ err }, "读不出有没有可探的服务器");
      return;
    }
    // 读库的那几毫秒里关停开始了、或者一轮起来了：轮末那一次会补上。
    if (stopping || running) return;
    if (should && timer === undefined) {
      timer = deps.timers.set(() => {
        timer = undefined;
        void round();
      }, deps.keepaliveMs);
    } else if (!should && timer !== undefined) {
      deps.timers.clear(timer);
      timer = undefined;
    }
  }

  function round(): Promise<void> {
    // 在跑：不叠一轮，等的是同一轮。
    if (running) return inFlight ?? Promise.resolve();
    if (stopping) return Promise.resolve();
    running = true;
    controller = new AbortController();
    const mine = controller;
    const flight = (async () => {
      const roundId = randomUUID();
      try {
        await deps.runRound({ signal: mine.signal, roundId });
      } catch (err) {
        // 验活不因为异常停摆（规格 RL-21：一轮里某台出错只影响这一台；这里兜住整轮的）。
        deps.log.error({ err, roundId }, "这一轮验活没有跑完");
      } finally {
        running = false;
        inFlight = undefined;
        controller = undefined;
      }
      // 每一轮结束后重估：已经约着的不动节拍，不该约而约着的收掉（档案都清掉了、服务器删光了）。
      await sync();
    })();
    inFlight = flight;
    return flight;
  }

  return {
    runRound: () => round(),
    sync: () => sync(),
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
      // 中止在跑的那一轮：执行器收掉进程、回 aborted；那一轮看到中止就不再记任何一台。
      controller?.abort();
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
