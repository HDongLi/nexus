import { ExecutorError, type ExecutorFailure } from "@nexus/servers";
import type { TimerHandle, Timers } from "@nexus/timers";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/**
 * 假服务器的小件（从 fake-server.ts 拆出来只为每个文件不超 400 行）：报错、挂到超时、等一会儿、文件的散列。
 * 等待一律走注入的定时器：测试拨表，这里就到点。
 */

export const failure = (
  kind: ExecutorFailure,
  stderr: string,
  exitCode: number | null,
  command: readonly string[],
): ExecutorError => new ExecutorError({ kind, stderr, exitCode, command });

export async function sha256OfFile(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

/** 挂起：直到 timeoutMs 到按超时拒绝；中途被中止就按中止拒绝（同 06a 假件的办法，用注入的定时器计时）。 */
export function hangUntilTimeout(
  timers: Timers,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  command: readonly string[],
): Promise<never> {
  return new Promise((_resolve, reject) => {
    let handle: TimerHandle | undefined;
    const onAbort = (): void => {
      if (handle !== undefined) timers.clear(handle);
      reject(failure("aborted", "", null, command));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    handle = timers.set(() => {
      signal?.removeEventListener("abort", onAbort);
      reject(failure("timed_out", "", null, command));
    }, timeoutMs);
  });
}

/** 等这么多毫秒（注入的定时器）；中途被中止按中止拒绝。 */
export function waitMs(
  timers: Timers,
  signal: AbortSignal | undefined,
  ms: number,
  command: readonly string[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    let handle: TimerHandle | undefined;
    const onAbort = (): void => {
      if (handle !== undefined) timers.clear(handle);
      reject(failure("aborted", "", null, command));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    handle = timers.set(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
  });
}

export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
