// 守护进程顺手盯着隧道（T-0080，2026-12-03）。
// 为什么要它：2026-12-03 00:18 开发服务器被 Windows 更新重启，后端任务靠开机触发器 43 秒后回来了，隧道任务——
// 两条任务计划除启动命令外一字不差——却没有被拉起，站点的接口 502 了约 40 分钟，直到有人上去手动拉起。
// 任务计划那一层为什么跳过它，普通账户读不到运行日志、查不出；这里不去猜：后端的守护进程一回来就每隔 PROBE_MS
// 探一次锁（tunnel-lock.ts），没人持有就把 tunnel.ts 拉起来、等它退出再看。任务计划里那一条留着也不冲突：
// 谁先拿到锁谁跑，没拿到的那个以 ALREADY_RUNNING_EXIT 退出，守护进程看见这个退出码不当失败、同一状态只记一行，
// 前一个退了下一拍就接过去。没有 tunnel 段时 serve 根本不建这一个，行为一字不差。
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { backoffDelayMs, STABLE_UPTIME_MS } from "./server-supervisor.ts";
import { killTree } from "./trial-procs.ts";
import { ALREADY_RUNNING_EXIT, tunnelRunning } from "./tunnel-lock.ts";

/** 两拍之间隔多久。30 秒：重启后至多半分钟隧道就回来；探一次只是一次本机回环连接，不贵。 */
export const PROBE_MS = 30_000;
const ROOT = join(import.meta.dirname, "..");
export const TUNNEL_TOOL = join(ROOT, "tools", "tunnel.ts");

const BUSY_LINE = "隧道由另一个进程在跑（多半是任务计划里那一条）：这里不拉，它退了下一拍再接";
const TAKEN_LINE = "隧道被另一个进程先拿到了锁：这里不拉，它退了下一拍再接";

export interface TunnelKeeperOptions {
  /** server.json 所在的目录：tunnel.ts --home、锁的名字都按它。 */
  home: string;
  /** tunnel.ts 的标准错误追加写进这个文件（它自己的话另写 tunnel.log）。 */
  logFile: string;
  /** 守护进程的话（进 serve.log）。 */
  say: (line: string) => void;
  /** 两拍之间隔多久。测试拨小。 */
  probeMs?: number;
  /** 拉起来的是哪个脚本。测试换成假的。 */
  tool?: string;
}

export interface TunnelKeeper {
  /** 连 tunnel.ts 一起收掉（按进程树，连它起的 ssh），等循环退出。幂等。 */
  stop(): Promise<void>;
  /** 循环退出时落定（stop 之后才会）。 */
  readonly done: Promise<void>;
}

const seconds = (ms: number): string => `${String(Math.round(ms / 1000))} 秒`;

export function startTunnelKeeper(options: TunnelKeeperOptions): TunnelKeeper {
  const probeMs = options.probeMs ?? PROBE_MS;
  const tool = options.tool ?? TUNNEL_TOOL;
  let child: ChildProcess | undefined;
  let stopped = false;
  let wake: (() => void) | undefined;
  // 同一个状态只记一行：锁一直被别人占着时不每一拍都写。
  let saidBusy = false;
  let saidTaken = false;

  const pause = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve) => {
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

  const done = (async (): Promise<void> => {
    let failures = 0;
    while (!stopped) {
      let waitMs = probeMs;
      if (await tunnelRunning(options.home)) {
        if (!saidBusy) options.say(BUSY_LINE);
        saidBusy = true;
        saidTaken = false;
      } else {
        saidBusy = false;
        // 文件描述符交给子进程：守护进程这边关掉自己的一份，子进程照写不误（同 serve 起后端的写法）。
        const fd = openSync(options.logFile, "a");
        const mine = spawn(process.execPath, [tool, "--home", options.home], {
          cwd: ROOT,
          stdio: ["ignore", "ignore", fd],
          windowsHide: true,
        });
        closeSync(fd);
        child = mine;
        const startedAt = Date.now();
        const code = await new Promise<number | null>((resolve) => {
          mine.once("exit", (value) => resolve(value));
          mine.once("error", () => resolve(null));
        });
        child = undefined;
        if (stopped) break;
        const ran = Date.now() - startedAt;
        if (code === ALREADY_RUNNING_EXIT) {
          if (!saidTaken) options.say(TAKEN_LINE);
          saidTaken = true;
        } else {
          saidTaken = false;
          // tunnel.ts 自己退了才算失败（它里面的 ssh 重连不归这里）：跑稳过就从头数，连着退就拉长间隔，同后端那套。
          if (ran >= STABLE_UPTIME_MS) failures = 0;
          failures += 1;
          waitMs = backoffDelayMs(failures);
          options.say(
            code === null
              ? `隧道起不来（spawn 失败），${seconds(waitMs)}后再拉`
              : `隧道退出：退出码 ${String(code)}，跑了 ${seconds(ran)}，${seconds(waitMs)}后再拉`,
          );
        }
      }
      if (stopped) break;
      await pause(waitMs);
    }
  })();

  let stopping: Promise<void> | undefined;
  return {
    stop(): Promise<void> {
      stopped = true;
      wake?.();
      stopping ??= (async (): Promise<void> => {
        const mine = child;
        if (mine?.pid !== undefined) await killTree(mine.pid);
        await done;
      })();
      return stopping;
    },
    done,
  };
}

/** status 那一行：探同一把锁。在不在任务计划里跑，这里都看得出来。 */
export async function tunnelStatusLine(home: string): Promise<string> {
  return (await tunnelRunning(home))
    ? "隧道：在跑（锁有人持有；不管是任务计划起的还是守护进程拉的）"
    : "隧道：没在跑（守护进程下一拍会拉；任务计划那一条也可以 start）";
}
