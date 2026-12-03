/**
 * 一拍的异常隔离与日志限流（规格 Q-49；设计 05「派发器」）。
 * 2026-12-03（T-0089，设计 09 裁决 2）从队列模块原样搬进这个包：数据工单的派工器要同一件东西，
 * 抄一份是三处同形的拷贝，让数据工单依赖队列模块只为它又读起来像两条队列没分家。行为不变，只有日志的形状
 * 从队列的 QueueLog 换成本包自己的最小形状（包里零依赖，不许反向依赖模块）。
 *
 * 限流按「一条活的编号 + 错误的首行」记次数（参数名沿用队列的叫法 taskId）：前 3 次每次都记，之后每 10 次记一次，
 * 行里带着累计次数；这条活下一拍成功了就清掉它的计数。派工器不因为异常停摆：出错的那一条这一拍跳过，下一拍重来。
 */

const ALWAYS_LOG = 3;
const EVERY = 10;

/** 用它的模块要记日志时的最小形状：应用把日志器传给模块，模块再传进来；本包不依赖任何日志库。 */
export interface ThrottleLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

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
  log: ThrottleLog,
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
