// clock.ts（2026-12-03，T-0091 并入主干时从 kit.ts 拆出）：集成测试用的可以拨的时钟、记在内存里的日志，和两个常量。
// 拆出来的原因：boot() 的入参类型（boot-options.ts）要用这两个类型，留在 kit.ts 就和它互相引用（依赖方向闸不许成环）。
// kit.ts 把这里的东西原样转出，引用方不用改。
import { pino, type Logger } from "pino";
import { logSerializers } from "../http/log-serializers.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const T0 = new Date("2026-11-27T00:00:00.000Z");

export interface Clock {
  now(): Date;
  tick(ms: number): void;
}

export function clock(start: Date = T0): Clock {
  const current = new Date(start.getTime());
  return {
    now: () => new Date(current.getTime()),
    tick: (ms) => {
      current.setTime(current.getTime() + ms);
    },
  };
}

export interface MemoryLog {
  log: Logger;
  /** 到此刻为止写下的每一行。 */
  entries(): Record<string, unknown>[];
}

export function memoryLog(): MemoryLog {
  const lines: string[] = [];
  // 序列化和 main.ts 的日志器同一份（写库的查询错不带参数，2026-12-03）：用例看到的日志行就是生产里会写下的那一行。
  const log = pino(
    { level: "debug", serializers: logSerializers },
    { write: (line: string) => void lines.push(line) },
  );
  return { log, entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}
