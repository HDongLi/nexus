import { describe, expect, it } from "vitest";
import { SemaphoreError, createBoundedSemaphore } from "./semaphore.ts";

describe("有界并发信号量与等待队列（GW-38）", () => {
  it("严格限制同时在途与排队上限，租约释放幂等且按 FIFO 唤醒", async () => {
    const sem = createBoundedSemaphore(1, 1);
    const lease1 = await sem.acquire();
    expect(sem.snapshot()).toEqual({ inFlight: 1, queued: 0, maxConcurrency: 1, maxQueued: 1 });

    let granted2 = false;
    const wait2 = sem.acquire().then((lease) => {
      granted2 = true;
      return lease;
    });
    expect(sem.snapshot()).toEqual({ inFlight: 1, queued: 1, maxConcurrency: 1, maxQueued: 1 });

    await expect(sem.acquire()).rejects.toMatchObject({ kind: "overloaded" });
    expect(granted2).toBe(false);

    lease1.release();
    // 幂等重复释放不破坏计数
    lease1.release();
    const lease2 = await wait2;
    expect(granted2).toBe(true);
    expect(sem.snapshot()).toEqual({ inFlight: 1, queued: 0, maxConcurrency: 1, maxQueued: 1 });

    lease2.release();
    expect(sem.snapshot()).toEqual({ inFlight: 0, queued: 0, maxConcurrency: 1, maxQueued: 1 });
  });

  it("排队期间触发 AbortSignal 立即出队且不占槽", async () => {
    const sem = createBoundedSemaphore(1, 2);
    const lease1 = await sem.acquire();
    const ac = new AbortController();
    const waiter = sem.acquire(ac.signal);
    expect(sem.snapshot().queued).toBe(1);

    ac.abort();
    const err = await waiter.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SemaphoreError);
    expect((err as SemaphoreError).kind).toBe("aborted");
    expect(sem.snapshot()).toEqual({ inFlight: 1, queued: 0, maxConcurrency: 1, maxQueued: 2 });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(sem.acquire(preAborted.signal)).rejects.toMatchObject({ kind: "aborted" });

    lease1.release();
    expect(sem.snapshot()).toEqual({ inFlight: 0, queued: 0, maxConcurrency: 1, maxQueued: 2 });
  });
});
