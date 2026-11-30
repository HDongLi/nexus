import { type ExecutorError } from "@nexus/servers";
import { isUnreachableFamily } from "./sentences.ts";
import type { Health } from "./schemas.ts";

/**
 * 健康七态怎么判（规格 RL-29、RL-33；设计 06b「探测与待发布」）。全是纯函数，单元测试表驱动，不碰数据库。
 * 落库在 prober.ts（一台服务器一个事务），SQL 在 repo.ts。
 */

/** 探测那条命令的一行：序号、活性、自启、状态码、版本。问不出来的格是空串。 */
export interface StatusLine {
  index: number;
  active: string;
  enabled: string;
  code: string;
  version: string;
}

/** 五格、制表符隔开；格数不对或序号不是数的那一行回 undefined（调用方按 unknown 记）。 */
export function parseStatusLines(stdout: string): Array<StatusLine | undefined> {
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const parts = line.split("\t");
      if (parts.length !== 5 || !/^\d+$/.test(parts[0] ?? "")) return undefined;
      const [index, active, enabled, code, version] = parts;
      return { index: Number(index), active, enabled, code, version } as StatusLine;
    });
}

export interface HealthInput {
  enabled: boolean;
  /** 发成过没有。 */
  deployed: boolean;
  /** 执行器整条命令的失败（没跑成时的那个错）；没有是 undefined。 */
  error: ExecutorError | undefined;
  /** 这条绑定在命令输出里对应的那一行；整条命令没成、或这一行读不出是 undefined。 */
  line: StatusLine | undefined;
}

/** 「没设自启」的两种说法：is-enabled 回 disabled 或 masked。 */
const NOT_ENABLED: ReadonlySet<string> = new Set(["disabled", "masked"]);

/**
 * 健康七态，按规格 RL-29 的次序判。
 * 「问不出来」的那几格（活性、自启、状态码是空的）是 unknown，哪怕健康路径回了 200——规格验收点名的那一例：
 * 旧系统的活性探测出错曾返回假，被画成「没在跑」，把不知道说成了没跑。
 */
export function healthOf(input: HealthInput): Health {
  if (!input.enabled) return "disabled";
  if (!input.deployed) return "not_deployed";
  if (input.error !== undefined) {
    return isUnreachableFamily(input.error.kind) ? "unreachable" : "unknown";
  }
  const line = input.line;
  if (line === undefined) return "unknown";
  if (line.active === "" || line.enabled === "" || line.code === "") return "unknown";
  if (line.active !== "active" && NOT_ENABLED.has(line.enabled)) return "stopped";
  if (line.active !== "active" || line.code !== "200") return "unhealthy";
  return "healthy";
}

/** 下一轮的连续计数：healthy、disabled、not_deployed 不数（清零），别的加一。 */
export function nextRounds(previous: number, next: Health): number {
  return next === "healthy" || next === "disabled" || next === "not_deployed" ? 0 : previous + 1;
}

/** 这一轮翻不翻转：第二轮才 down（之后一直不健康不重发）；发过 down 的回到 healthy 第一轮就 up。 */
export function flipOf(previousRounds: number, next: Health): "down" | "up" | undefined {
  if (next === "healthy") return previousRounds >= 2 ? "up" : undefined;
  if (next === "disabled" || next === "not_deployed") return undefined;
  return previousRounds === 1 ? "down" : undefined;
}
