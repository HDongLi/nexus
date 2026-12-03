import type { TimerHandle, Timers } from "./real.ts";
import type { ThrottleLog } from "./throttle.ts";

/**
 * 按需醒来的派工器（设计 05「派发器」；规格 Q-22、Q-44 到 Q-49）。它不是线程，是一个定时器：
 * 有活就按节拍一拍一拍跑，跑完再约；叫醒一声立刻跑一拍；一条活都没有时不约定时器。
 * 2026-12-03（T-0089，设计 09 裁决 2）从队列模块原样搬进这个包：队列的派发器和数据工单的派工器是同一件东西
 * （定时器、互斥、叫醒、关停），一拍的活由用它的模块自己给（runTick）。行为不变。
 *
 * 相容于条款 15 的四条理由（规格「写者唯一」一节）：它不占线程，醒一次是一串有限的异步步骤；
 * 定时器的句柄记在用它的模块里（登记），关停钩子清掉它；定时器 unref 不吊住进程；状态全在库里，
 * 进程死了下次启动对账接上。旧系统的两个教训都堵上：定时器有登记，一拍的异常进日志。
 *
 * 定时器只经构造参数 timers 设与清，真实现每个都 unref。
 */

/** 一个对象，runTick() 是「跑一拍」。 */
export interface Dispatcher {
  /** 跑一拍；和在跑的那一拍互斥。测试直接调，不等定时器醒。 */
  runTick(): Promise<void>;
  /** 叫醒：没在跑就立刻跑一拍；在跑就记一笔，跑完只补一拍。关停之后不再叫得醒。 */
  wake(): void;
  /** 没有在跑的一拍时兑现；测试用它等一拍跑完，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：清定时器，不再开新的；在跑的那一拍最多等 shutdownWaitMs。不改任何记录的状态。 */
  shutdown(): Promise<void>;
  state(): { scheduled: boolean; running: boolean; wakePending: boolean };
}

export interface DispatcherDeps {
  /** 一拍的活。 */
  runTick(): Promise<void>;
  /** 库里还有没有没处置完的活：一拍最后一个读数，还有活才约下一拍（规格 Q-45）。 */
  hasOpenWork(): Promise<boolean>;
  timers: Timers;
  tickMs: number;
  shutdownWaitMs: number;
  log: ThrottleLog;
}

export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  let running = false;
  let wakePending = false;
  let stopping = false;
  /** 登记着的两个定时器句柄：下一拍的、叫醒那一拍的。 */
  let timer: TimerHandle | undefined;
  let wakeTimer: TimerHandle | undefined;
  /** 在跑的那一拍（关停等它）。 */
  let inFlight: Promise<void> | undefined;
  /** 库里还有没有没处置完的活。 */
  let busy = false;

  function schedule(): void {
    if (stopping || !busy || timer !== undefined) return;
    timer = deps.timers.set(() => {
      timer = undefined;
      void beat();
    }, deps.tickMs);
  }

  function clearTimer(handle: TimerHandle | undefined): void {
    if (handle !== undefined) deps.timers.clear(handle);
  }

  function beat(): Promise<void> {
    if (running) {
      // 在跑：只记一笔，跑完只补一拍（规格 Q-22 不叠拍）。
      wakePending = true;
      return inFlight ?? Promise.resolve();
    }
    if (stopping) return Promise.resolve();
    // 这一拍本身就把叫醒的那一笔覆盖了：挂着的那只叫醒定时器收掉，免得跑完再多跑一拍。
    clearTimer(wakeTimer);
    wakeTimer = undefined;
    running = true;
    const flight = (async () => {
      try {
        do {
          wakePending = false;
          try {
            await deps.runTick();
          } catch (err: unknown) {
            // 派工器不因为异常停摆（规格 Q-49）。
            deps.log.error({ err }, "这一拍没有跑完");
          }
          try {
            busy = await deps.hasOpenWork();
          } catch (err: unknown) {
            // 读不出来就按原先的认识约下一拍：宁可多醒一次，不可悄悄停下。
            deps.log.error({ err }, "读不出还有没有没处置完的活");
          }
        } while (wakePending && !stopping);
      } finally {
        running = false;
        inFlight = undefined;
      }
      // 最后一个读数说没有活了：上一拍约下的那一只收掉——一条活都没有时不留定时器（规格 Q-45）。
      // 2026-11-29 实弹补：入队叫醒的那一拍跑完、又被人取消时，10 秒那一只还挂着，白醒一回。
      if (!busy) {
        clearTimer(timer);
        timer = undefined;
      }
      schedule();
    })();
    inFlight = flight;
    return flight;
  }

  return {
    runTick: () => beat(),
    wake() {
      if (stopping) return;
      if (running) {
        wakePending = true;
        return;
      }
      // 2026-11-29 实现定下（偏离设计稿的骨架）：叫醒经 timers 设一只 0 毫秒的定时器，不直接起拍。
      // 真定时器下一轮事件循环就着，和「立刻」没有差别；换来的是所有由时间触发的拍都走登记过的 timers，
      // 测试用假定时器就能决定何时跑（入队之后任务稳定停在排队，不被后台那一拍抢走）。
      if (wakeTimer === undefined) {
        wakeTimer = deps.timers.set(() => {
          wakeTimer = undefined;
          void beat();
        }, 0);
      }
    },
    async whenIdle() {
      // 在跑时被叫醒会补一拍：等到真的没有在跑的那一拍为止。挂着还没着的叫醒定时器不算在跑。
      while (running) {
        const flight = inFlight;
        if (flight === undefined) return;
        await flight;
      }
    },
    async shutdown() {
      stopping = true;
      wakePending = false;
      clearTimer(timer);
      timer = undefined;
      clearTimer(wakeTimer);
      wakeTimer = undefined;
      const flight = inFlight;
      if (flight === undefined) return;
      // 等待用的定时器也登记：到点或那一拍跑完，两头都把它清掉，关停后定时器队列是空的（规格 Q-45、Q-47）。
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
    state: () => ({
      scheduled: timer !== undefined || wakeTimer !== undefined,
      running,
      wakePending,
    }),
  };
}
