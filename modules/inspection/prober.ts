import type { TimerHandle, Timers } from "@nexus/timers";
import { listModels } from "./model-client.ts";
import { readModelsReply } from "./rules.ts";
import type { InspectionLog } from "./shared.ts";

/**
 * 探活（规格 IN-16、IN-27；设计 12「探活」，2026-12-03 T-0095）。它不是线程，是一个定时器：定时器、互斥、重估与关停
 * 的做法照 `modules/servers/keepalive.ts` 和 `modules/deploy/runner.ts`，不借它们的代码（那两样各住在业务模块里，
 * 安检不为一个骨架多出一条模块依赖）。
 *
 * - 约不约：`model.enabled` 真、`url` 非空、凭据配了，三条都真才探；否则不约，alive 是 unknown——已经探过的，
 *   结果跟着复位（时刻、引擎名、自报的模型名都清空）：管理员关了模型层或清了地址，状态里不留一个并没有在探的「在线」
 *   （规格 IN-16；2026-12-03 审查 review-12 的 D-02，原先只清定时器）。
 * - 启动时叫醒第一轮、不等它跑完；每轮**结束**之后 60 秒约下一轮（跑久了不会叠拍）。
 *   管理员改了 `model.enabled` 或 `url`（事务提交之后）立刻叫醒一轮（wake）；一轮在跑时记下，轮末补上。
 * - 一轮：`GET <基址>/v1/models`，带 Bearer 凭据，至多等 2 秒。2xx 且回应是 JSON → up，记时刻、引擎名和自报的模型名；
 *   连不上、超时、非 2xx、回应不是 JSON → down，引擎名和模型名清空。凭据不对（401、403）也是 down：状态只有三态，分不出，记一行警告。
 * - 只读上一次的结果：状态路由不探。
 * - 定时器只经构造参数 timers 设与清，句柄记在这里；关停先清定时器、再中止在跑的那一轮、至多等 shutdownWaitMs。
 */

export type Alive = "unknown" | "up" | "down";

export interface ProberState {
  alive: Alive;
  aliveCheckedAt: Date | undefined;
  /** 探活回应里自报的引擎名（至多 40 个码点）；没有就是空串。 */
  backend: string;
  /** 引擎自报的模型名，只在内存里（问一次时用）。 */
  model: string;
  scheduled: boolean;
  running: boolean;
  stopping: boolean;
}

export interface Prober {
  /** 启动后叫醒第一轮，不等它跑完。 */
  start(): void;
  /**
   * 重估「约不约」：该约而没约就约，不该约而约着就清、上一轮的结果复位成 unknown；已经约着的不动节拍。
   * 一轮在跑时什么都不做，轮末那一次补上。
   */
  sync(): void;
  /** 管理员改了开关或地址之后叫醒一轮：没在跑就立刻跑；在跑就记下，轮末补一轮。关停之后不接。 */
  wake(): void;
  /** 跑一轮并等它跑完（测试直接调）。和在跑的那一轮互斥。 */
  runRound(): Promise<void>;
  /** 没有在跑的一轮时兑现。测试用它等一轮跑完，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：置关停中、清定时器、中止在跑的那一轮、至多等 shutdownWaitMs。 */
  shutdown(): Promise<void>;
  state(): ProberState;
}

export interface ProberDeps {
  now(): Date;
  timers: Timers;
  log: InspectionLog;
  credential: string | undefined;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  replyMaxBytes: number;
  shutdownWaitMs: number;
  /** 此刻配置快照里探活要看的两样（同步读，不读库）。 */
  config(): { modelEnabled: boolean; url: string };
}

interface RoundResult {
  alive: Exclude<Alive, "unknown">;
  backend: string;
  model: string;
}

/** 一次探活：只看能不能列出模型、回应里自报了什么。失败的原因只进日志，不进状态（状态只有三态）。 */
async function probe(deps: ProberDeps, signal: AbortSignal): Promise<RoundResult> {
  const down: RoundResult = { alive: "down", backend: "", model: "" };
  const result = await listModels(
    { base: deps.config().url, credential: deps.credential ?? "" },
    {
      timers: deps.timers,
      timeoutMs: deps.probeTimeoutMs,
      signal,
      maxBytes: deps.replyMaxBytes,
    },
  );
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      // 状态分不出「凭据错了」：记一行警告，不带凭据（设计 12「遗留」）。
      deps.log.warn({ status: result.status }, "模型层拒绝了凭据（探活回 401 或 403）");
    }
    return down;
  }
  const read = readModelsReply(result.json);
  return read === undefined ? down : { alive: "up", backend: read.backend, model: read.model };
}

export function createProber(deps: ProberDeps): Prober {
  let alive: Alive = "unknown";
  let aliveCheckedAt: Date | undefined;
  let backend = "";
  let model = "";
  let running = false;
  let stopping = false;
  let again = false;
  /** 登记着的定时器句柄：下一轮的。 */
  let timer: TimerHandle | undefined;
  /** 在跑的那一轮（关停时中止它、等它）。 */
  let inFlight: Promise<void> | undefined;
  let controller: AbortController | undefined;

  const shouldRun = (): boolean => {
    const config = deps.config();
    return config.modelEnabled && config.url !== "" && deps.credential !== undefined;
  };

  function sync(): void {
    if (stopping || running) return;
    if (shouldRun()) {
      if (timer === undefined) {
        timer = deps.timers.set(() => {
          timer = undefined;
          void round();
        }, deps.probeIntervalMs);
      }
      return;
    }
    // 不该探了（管理员关了模型层、或清了地址）：约着的下一轮收掉，上一轮的结果也复位（2026-12-03 审查 D-02）
    if (timer !== undefined) {
      deps.timers.clear(timer);
      timer = undefined;
    }
    alive = "unknown";
    aliveCheckedAt = undefined;
    backend = "";
    model = "";
  }

  function round(): Promise<void> {
    // 在跑：不叠一轮，等的是同一轮。
    if (running) return inFlight ?? Promise.resolve();
    if (stopping) return Promise.resolve();
    running = true;
    controller = new AbortController();
    const mine = controller;
    const flight = (async () => {
      try {
        if (shouldRun()) {
          const result = await probe(deps, mine.signal);
          // 关停中途（被中止）：不再记，状态停在上一轮。
          if (!mine.signal.aborted && !stopping) {
            if (result.alive !== alive) {
              deps.log.info?.(
                { alive: result.alive, backend: result.backend },
                "模型层的探活结果变了",
              );
            }
            alive = result.alive;
            aliveCheckedAt = deps.now();
            backend = result.backend;
            model = result.model;
          }
        }
      } catch (err: unknown) {
        // 探活不因为异常停摆：这一轮算没探成，下一轮照约。
        deps.log.error({ err }, "这一轮探活没有跑完");
      } finally {
        running = false;
        inFlight = undefined;
        controller = undefined;
      }
      // 在跑时有人叫醒过（改了开关或地址）：立刻补一轮，不等节拍。
      if (again && !stopping) {
        again = false;
        void round();
        return;
      }
      // 每一轮结束后重估：已经约着的不动节拍，不该约而约着的收掉（模型层关了、地址清了）。
      sync();
    })();
    inFlight = flight;
    return flight;
  }

  return {
    start() {
      void round();
    },
    sync,
    wake() {
      if (stopping) return;
      if (running) {
        again = true;
        return;
      }
      void round();
    },
    runRound: () => round(),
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
      // 中止在跑的那一轮：出站客户端看到中止就落定；那一轮看到中止就不再记。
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
    state: () => ({
      alive,
      aliveCheckedAt,
      backend,
      model,
      scheduled: timer !== undefined,
      running,
      stopping,
    }),
  };
}
