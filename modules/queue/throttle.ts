import type { QueueLog } from "./shared.ts";

/**
 * 一拍的异常隔离与日志限流（规格 Q-49；设计 05「派发器」）。拆成自己的文件只为了不成环：
 * 派发器调派发、收尾、处置，它们三个都要这一层包着，放回派发器里就互相 import 了。
 *
 * 限流按「任务编号 + 错误的首行」记次数：前 3 次每次都记，之后每 10 次记一次，行里带着累计次数；
 * 这条任务下一拍成功了就清掉它的计数。派发器不因为异常停摆：出错的那一条这一拍跳过，下一拍重来。
 */

const ALWAYS_LOG = 3;
const EVERY = 10;

export interface ThrottleDecision {
  /** 这一次记不记日志。 */
  log: boolean;
  /** 同一个错误累计出现到第几次。 */
  count: number;
}

export interface LogThrottle {
  /** 记一次出现，回这一次记不记。 */
  record(taskId: string, err: unknown): ThrottleDecision;
  /** 这条任务这一拍成功了：清掉它的计数。 */
  clear(taskId: string): void;
}

/** 错误的首行：多行报错只认第一行当键。 */
export function firstLineOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split("\n")[0] ?? "").trim();
}

export function createLogThrottle(): LogThrottle {
  const counts = new Map<string, number>();
  return {
    record(taskId, err) {
      const key = `${taskId}\u0000${firstLineOf(err)}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { log: count <= ALWAYS_LOG || (count - ALWAYS_LOG) % EVERY === 0, count };
    },
    clear(taskId) {
      for (const key of counts.keys()) {
        if (key.startsWith(`${taskId}\u0000`)) counts.delete(key);
      }
    },
  };
}

/**
 * 一条任务的一步包一层：成了就清它的计数；抛了只记日志、回 undefined，不往上抛。
 * 日志带任务编号和这一拍的标识（规格 Q-49）。
 */
export async function guarded<T>(
  log: QueueLog,
  throttle: LogThrottle,
  info: { taskId: string; tickId: string; step: string },
  work: () => Promise<T>,
): Promise<T | undefined> {
  try {
    const result = await work();
    throttle.clear(info.taskId);
    return result;
  } catch (err: unknown) {
    const decision = throttle.record(info.taskId, err);
    if (decision.log) {
      log.error({ err, ...info, count: decision.count }, "这条任务这一拍没有处理完，下一拍重来");
    }
    return undefined;
  }
}
