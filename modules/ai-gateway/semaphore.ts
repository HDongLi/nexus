/**
 * 有界并发信号量与等待队列（GW-38，设计 P5「有界并发闸与流式全生命周期占槽」，2026-12-06）。
 *
 * - 同时在途上限 maxConcurrency，等待队列上限 maxQueued；队满立即抛出 SemaphoreError("overloaded")。
 * - 排队期间若 AbortSignal 触发中止，立即从队列移出并抛出 SemaphoreError("aborted")，不占槽。
 * - 租约 release() 幂等，可安全在 finally/cancel/end 多处调用，确保只归还一次并发槽。
 */

export type SemaphoreErrorKind = "overloaded" | "aborted";

export class SemaphoreError extends Error {
  readonly kind: SemaphoreErrorKind;

  constructor(kind: SemaphoreErrorKind, message: string) {
    super(message);
    this.name = "SemaphoreError";
    this.kind = kind;
  }
}

export interface SemaphoreLease {
  release(): void;
}

export interface SemaphoreSnapshot {
  inFlight: number;
  queued: number;
  maxConcurrency: number;
  maxQueued: number;
}

export interface BoundedSemaphore {
  acquire(signal?: AbortSignal): Promise<SemaphoreLease>;
  snapshot(): SemaphoreSnapshot;
}

interface Waiter {
  grant: (lease: SemaphoreLease) => void;
  abort: () => void;
  cleanup: () => void;
}

export function createBoundedSemaphore(
  maxConcurrency: number,
  maxQueued: number,
): BoundedSemaphore {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error(`maxConcurrency 须为正整数，收到 ${String(maxConcurrency)}`);
  }
  if (!Number.isInteger(maxQueued) || maxQueued < 0) {
    throw new Error(`maxQueued 须为非负整数，收到 ${String(maxQueued)}`);
  }

  let inFlight = 0;
  const queue: Waiter[] = [];

  function makeLease(): SemaphoreLease {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        const next = queue.shift();
        if (next !== undefined) {
          next.cleanup();
          next.grant(makeLease());
          return;
        }
        inFlight -= 1;
      },
    };
  }

  return {
    acquire(signal) {
      if (signal?.aborted === true) {
        return Promise.reject(new SemaphoreError("aborted", "等待并发槽前请求已中止"));
      }
      if (inFlight < maxConcurrency) {
        inFlight += 1;
        return Promise.resolve(makeLease());
      }
      if (queue.length >= maxQueued) {
        return Promise.reject(new SemaphoreError("overloaded", "AI 网关并发槽与等待队列已满"));
      }
      return new Promise<SemaphoreLease>((resolve, reject) => {
        const onAbort = (): void => {
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
          waiter.cleanup();
          waiter.abort();
        };
        const waiter: Waiter = {
          grant: (lease) => resolve(lease),
          abort: () => reject(new SemaphoreError("aborted", "排队等待并发槽期间请求已中止")),
          cleanup: () => {
            signal?.removeEventListener("abort", onAbort);
          },
        };
        queue.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    snapshot: () => ({
      inFlight,
      queued: queue.length,
      maxConcurrency,
      maxQueued,
    }),
  };
}
