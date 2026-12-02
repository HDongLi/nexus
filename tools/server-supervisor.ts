// 常驻的规矩（T-0070，2026-12-02）：起一个进程，它自己退了就按退避再拉，被叫停就连它一起收。
// serve.ts（后端）和 tunnel.ts（ssh）共用这一份：两条任务计划的常驻行为只写一次、测一次。
import type { ChildProcess } from "node:child_process";
import { killTree } from "./trial-procs.ts";

/** 第一次重试前等 5 秒，之后每次翻倍。 */
export const BACKOFF_BASE_MS = 5_000;
/** 退避的封顶。 */
export const BACKOFF_MAX_MS = 60_000;
/** 跑满这么久算拉起成功：之后再退，退避从头算。 */
export const STABLE_UPTIME_MS = 30_000;
/**
 * 被叫停时给子进程多久自己退。后端自己的收尾封顶 30 秒（apps/api/src/main.ts 的 SHUTDOWN_GRACE_MS），比它长一点。
 */
export const STOP_GRACE_MS = 35_000;

/** 连着失败 failures 次之后、下一次重试前等多久（failures 从 1 起）：5、10、20、40、60、60……秒。 */
export function backoffDelayMs(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

export interface ExitInfo {
  /** 退出码；进程根本没起起来时是 null。 */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** 起来了（true）还是 spawn 就失败了（false）。 */
  spawned: boolean;
  /** 活了多久。 */
  uptimeMs: number;
  /** 多久以后再拉；正在被叫停时是 null（不再拉）。 */
  retryInMs: number | null;
}

export interface SupervisorOptions {
  /** 起一个实例（它的输出由调用方接好）。 */
  start: () => ChildProcess | Promise<ChildProcess>;
  /** 每次起之前调：写分隔行、转日志。attempt 从 1 起。 */
  beforeStart?: (attempt: number) => Promise<void> | void;
  /** 实例退出之后调一次。 */
  afterExit?: (info: ExitInfo) => void;
  /** 重试之前等多久。测试里换成不等。 */
  retryWait?: (ms: number) => Promise<void>;
  /** 跑满多久算拉起成功。 */
  stableMs?: number;
  /** 被叫停时给子进程多久自己退出，超时按进程树结束。 */
  stopGraceMs?: number;
}

export interface Supervisor {
  /** 循环结束、子进程已经收掉的时候兑现。 */
  readonly done: Promise<void>;
  /** 被叫停：让子进程自己退（超时按进程树结束），退避里的等待立刻结束，之后不再拉。 */
  stop(): void;
}

type Exit = Pick<ExitInfo, "code" | "signal" | "spawned">;

/** 等子进程退出。spawn 失败（PATH 上没有 ssh 这类）走 error 事件，也算一次退出。只兑现一次。 */
function waitExit(child: ChildProcess): Promise<Exit> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: Exit): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // 监听不摘：收尾时再冒出来的 error 事件也不能变成没人接的异常。
    child.on("error", () => settle({ code: null, signal: null, spawned: false }));
    child.on("close", (code, signal) => settle({ code, signal, spawned: true }));
  });
}

/**
 * 让子进程收尾退出。类 Unix 先发 SIGTERM（后端收到它干净地停）。
 * Windows 上不发：同一个控制台里的 Ctrl+C 系统已经送到了它手里；往 Windows 进程发信号等于直接结束它，
 * 它就走不了收尾（同试用启动器 2026-11-30 的实测）。等 graceMs 还没退，按进程树结束，连它起的子进程一起。
 */
async function endChild(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== "win32") {
    try {
      child.kill("SIGTERM");
    } catch {
      // 已经不在了。
    }
  }
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<"tooLong">((resolve) => {
    timer = setTimeout(() => resolve("tooLong"), graceMs);
  });
  const outcome = await Promise.race([exited, tooLong]);
  clearTimeout(timer);
  if (outcome === "tooLong" && child.pid !== undefined) await killTree(child.pid);
}

/**
 * 守着一个进程。它自己退出（不是被叫停）就按退避再拉；拉起后跑满 stableMs 就把退避复位；
 * stop() 之后不再拉，当前这一个收掉了 done 才兑现。
 */
export function startSupervisor(options: SupervisorOptions): Supervisor {
  const stableMs = options.stableMs ?? STABLE_UPTIME_MS;
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  let stopping = false;
  let current: ChildProcess | undefined;
  let failures = 0;
  let attempt = 0;
  let wake: (() => void) | undefined;
  let ending: Promise<void> | undefined;

  // 缺省的等待是一个能被叫停打断的定时器：stop() 一来就把定时器清掉，不留一个几十秒的尾巴拖着事件循环。
  const defaultWait = (ms: number): Promise<void> => {
    if (stopping) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  };
  const waitBeforeRetry = options.retryWait ?? defaultWait;

  const loop = async (): Promise<void> => {
    while (!stopping) {
      attempt += 1;
      await options.beforeStart?.(attempt);
      if (stopping) break;
      const child = await options.start();
      // 起的过程中被叫停：这一个刚出来就收掉，不算一次运行。
      if (stopping) {
        await endChild(child, 0);
        break;
      }
      current = child;
      const beganAt = Date.now();
      const exit = await waitExit(child);
      current = undefined;
      const uptimeMs = Date.now() - beganAt;
      if (stopping) break;
      if (uptimeMs >= stableMs) failures = 0;
      const retryInMs = backoffDelayMs(failures + 1);
      failures += 1;
      options.afterExit?.({ ...exit, uptimeMs, retryInMs });
      await waitBeforeRetry(retryInMs);
    }
    // stop() 里发起的收尾（等它自己退、超时按进程树结束）落定了，done 才算落定。
    await ending;
  };

  return {
    done: loop(),
    stop() {
      if (stopping) return;
      stopping = true;
      wake?.();
      const child = current;
      if (child !== undefined) ending = endChild(child, stopGraceMs);
    },
  };
}
