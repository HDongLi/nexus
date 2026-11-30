import { execFile } from "node:child_process";
import { cpus, freemem, platform, release, totalmem } from "node:os";
import { promisify } from "node:util";
import type { Reply } from "./kit.ts";

/**
 * 量测文件公用的小件（2026-12-01 T-0059，服务器、发布两个模块的量测）：计时、分位数、量测的条件。
 * 只有 *.perf.test.ts 会 import 它。队列和会话的那两份量测比它早，各自带着同款的小函数，没有回头去改。
 * 这里不 import vitest：这个目录下的辅助文件不许依赖开发依赖（架构闸 not-to-dev-dep），要断言的交给量测文件。
 * 数字记进模块卡的「实测」，不当验收（AGENTS.md「量测」）。
 */

const execFileAsync = promisify(execFile);

/** 一次请求：回应和它的墙钟用时（毫秒）。计时从发请求到读完回应的正文，同队列的量测。 */
export interface Sample {
  reply: Reply;
  ms: number;
}

/** 打一次并计时。 */
export async function oneSample(fire: () => Promise<Reply>): Promise<Sample> {
  const startedAt = performance.now();
  const reply = await fire();
  return { reply, ms: performance.now() - startedAt };
}

/** 连打 count 次：第 i 次打什么由调用方按 i 定（每一样本都得是一次真写的时候用得上）。 */
export async function fireTimes(
  count: number,
  fire: (index: number) => Promise<Reply>,
): Promise<Sample[]> {
  const samples: Sample[] = [];
  for (let index = 0; index < count; index += 1) samples.push(await oneSample(() => fire(index)));
  return samples;
}

/** 去掉暖机的那几次，只留计量的用时。 */
export function steady(samples: readonly Sample[], warmup: number): number[] {
  return samples.slice(warmup).map((sample) => sample.ms);
}

/** 每一次的回应都得是给的状态码：不然量到的是别的路（404、400、「没变不写」），数字没有意义。 */
export function allStatus(samples: readonly Sample[], status: number): void {
  for (const { reply } of samples) {
    if (reply.status !== status) {
      throw new Error(
        `回应是 ${String(reply.status)}，不是 ${String(status)}：${JSON.stringify(reply.body)}`,
      );
    }
  }
}

export interface Stats {
  /** 样本数。 */
  n: number;
  /** 中位数。 */
  p50: number;
  p95: number;
  max: number;
}

/** p50、p95、最大（毫秒，保留一位小数）。p95 同队列量测的取法：排好序取第 ⌈0.95 × n⌉ 个（n 是 10 时就是最大值）。 */
export function stats(samples: readonly number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  const round = (value: number): number => Math.round(value * 10) / 10;
  return {
    n: samples.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1] ?? 0),
  };
}

/** 一条路由的名字和它的数字。名字是数据（元组的第一个元素），不写成对象的键：中文的键格式化工具会当成标识符把引号去掉。 */
export type Named = readonly [name: string, measured: Stats];

/** 一块数字：「PERF」加标题加「名字 → 数字」的一行 JSON，交给量测文件 console.log（default 报告器把它成块印出来）。 */
export function block(title: string, entries: readonly Named[]): string {
  return `PERF ${title} ${JSON.stringify(Object.fromEntries(entries))}`;
}

/** 一段不走路由的工作的墙钟用时（毫秒）：一轮验活、一轮探测、一条发布从头到尾。 */
export async function timed(work: () => Promise<unknown>): Promise<number> {
  const startedAt = performance.now();
  await work();
  return performance.now() - startedAt;
}

/** 此刻的处理器负载（百分比）。非 Windows、或者问不出来，就照实说没量。 */
async function cpuLoad(): Promise<string> {
  if (process.platform !== "win32") return "CPU 非 Windows 没量";
  try {
    const { stdout } = await execFileAsync("powershell", [
      "-NoProfile",
      "-Command",
      "(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average",
    ]);
    return `CPU ${stdout.trim()}%`;
  } catch {
    return "CPU 没量出来";
  }
}

/**
 * 量测的条件：日期、系统、Node、核数、内存、负载。模块卡「实测」的表下要写明这几样，量测文件开头先打一行存证。
 * 负载在量之前读：量到一半去起 PowerShell 自己就会把数字搅了。
 */
export async function conditions(): Promise<string> {
  const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const load = await cpuLoad();
  return `${new Date().toISOString()}、${platform()} ${release()}、Node ${process.version}、${String(cpus().length)} 核、空闲内存 ${gb(freemem())} / ${gb(totalmem())}、${load}`;
}
