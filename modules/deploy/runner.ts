import type { Timers, TimerHandle } from "@nexus/timers";
import type { ReleaseRow } from "./repo.ts";
import type { DeployLog } from "./shared.ts";

/**
 * 在途发布的登记表（设计 06b「发布在平台进程里怎么跑」，2026-11-30；规格 RL-50、RL-51）。
 *
 * 每条在途的发布是一个异步的状态机——一串 await，步与步之间直接衔接，不留线程。和队列的派发器、
 * 服务器的验活同一个纪律（Q-45、任务书条款 15）：不占线程；定时器只经构造参数 timers 设与清，句柄记在这里，
 * 真实现 unref；关停钩子清；状态全在库里——平台死了，启动对账接手。不同服务器、不同工程的发布各自并行。
 *
 * 定时器只管一样：一次发布的总时限（规格 RL-50，缺省 20 分钟）。到点中止那条在跑的命令，状态机看到
 * 「被中止而平台没有在关停」就是超了总时限的失败。关停时平台自己收命令，状态机看到 stopping 就直接返回，不写任何状态。
 */

/** 状态机从登记表手里拿到的东西。 */
export interface FlightControl {
  /** 七步的命令都带着它：总时限到点、平台关停时被中止。 */
  signal: AbortSignal;
  /** 失败处置（自动回退）用的另一条信号：只在平台关停时被中止——总时限到了也得把线上切回去。 */
  recoverySignal: AbortSignal;
  /** 平台是不是在关停。真的时候状态机不再写任何状态（规格 RL-51）。 */
  stopping(): boolean;
}

export interface RunnerDeps {
  /** 一条发布的一生（骨架在 steps.ts）。抛了只记日志：发布记录停在 running，启动对账接手。 */
  run(release: ReleaseRow, control: FlightControl): Promise<void>;
  timers: Timers;
  totalMs: number;
  shutdownWaitMs: number;
  log: DeployLog;
}

export interface Runner {
  /** 事务提交之后才调它（先落库再动手，A-28）：登记、约总时限、起状态机。关停之后一律不起。 */
  start(release: ReleaseRow): void;
  /** 没有在途的发布时兑现。测试用它等发布跑完，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：置 stopping、清总时限的定时器、中止在跑的命令，至多等 shutdownWaitMs。不改任何发布记录的状态。 */
  shutdown(): Promise<void>;
  isStopping(): boolean;
  state(): { inFlight: number; stopping: boolean };
}

interface Flight {
  flight: Promise<void>;
  steps: AbortController;
  recovery: AbortController;
  deadline: TimerHandle | undefined;
}

export function createRunner(deps: RunnerDeps): Runner {
  const flights = new Map<string, Flight>();
  let stopping = false;

  function start(release: ReleaseRow): void {
    if (stopping) {
      // 平台正在关停：这一条不起。发布记录已经是 running，启动对账会按线上实际是哪一版处置它。
      deps.log.warn({ releaseId: release.id }, "平台正在关停，这条发布不跑；启动对账接手");
      return;
    }
    if (flights.has(release.id)) return;
    const steps = new AbortController();
    const recovery = new AbortController();
    const entry: Flight = { flight: Promise.resolve(), steps, recovery, deadline: undefined };
    entry.flight = (async () => {
      try {
        await deps.run(release, {
          signal: steps.signal,
          recoverySignal: recovery.signal,
          stopping: () => stopping,
        });
      } catch (err: unknown) {
        deps.log.error({ err, releaseId: release.id }, "这条发布的状态机没有跑完");
      } finally {
        // 收场时清掉总时限那只定时器。
        if (entry.deadline !== undefined) deps.timers.clear(entry.deadline);
        flights.delete(release.id);
      }
    })();
    flights.set(release.id, entry);
    entry.deadline = deps.timers.set(() => {
      // 只中止命令，不置 stopping：状态机据此认出是「超了总时限」，不是关停。
      steps.abort();
    }, deps.totalMs);
  }

  return {
    start,
    async whenIdle() {
      // 等的时候可能又有新的登记进来（自动发布）：等到真的空了为止。
      for (;;) {
        const current = [...flights.values()];
        if (current.length === 0) return;
        await Promise.all(current.map((entry) => entry.flight));
      }
    },
    async shutdown() {
      stopping = true;
      for (const entry of flights.values()) {
        if (entry.deadline !== undefined) deps.timers.clear(entry.deadline);
        entry.deadline = undefined;
      }
      const pending = [...flights.values()];
      // 先叫状态机收手（它们看到 stopping 就返回），再收两条信号上的命令。
      for (const entry of pending) entry.steps.abort();
      for (const entry of pending) entry.recovery.abort();
      if (pending.length === 0) return;
      // 等待用的定时器也登记：到点或它们都收手了，两头都把它清掉，关停后定时器队列是空的。
      await new Promise<void>((resolve) => {
        let handle: TimerHandle | undefined;
        const done = (): void => {
          if (handle !== undefined) deps.timers.clear(handle);
          resolve();
        };
        handle = deps.timers.set(done, deps.shutdownWaitMs);
        void Promise.all(pending.map((entry) => entry.flight)).then(done, done);
      });
    },
    isStopping: () => stopping,
    state: () => ({ inFlight: flights.size, stopping }),
  };
}
