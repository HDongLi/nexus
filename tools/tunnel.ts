// 到边缘的反向隧道（T-0070，2026-12-02）和本地转发（T-0076，2026-12-02）：
//   node tools/tunnel.ts --home <目录> [--print]
// 按 server.json 的 tunnel 段拼 ssh -N -R 并常驻：断了按退避重连（5 秒起翻倍、60 秒封顶、连上跑满 30 秒复位）。
// tunnel.forwards 里每一条再拼一条 ssh -N -L 127.0.0.1:<listenPort>:<targetHost>:<targetPort>，各自一个常驻的 ssh、
// 各自退避：某一条断了不影响反向隧道和别的转发。没有 tunnel 段就什么都不做、退出码 0：这一台不对外，
// 任务计划里那一条照样可以注册。
// 拼命令在 server-tunnel.ts、常驻在 server-supervisor.ts、单实例锁在 tunnel-lock.ts（都带单元测试）；这里只认参数、接日志、装信号。
// 单实例（T-0080，2026-12-03）：同一个 --home 目录下同一时间只跑一个——后端的守护进程（serve.ts）会盯着这把锁，
// 没人持有就把这一个拉起来；任务计划里那一条留着也不冲突，谁先拿到锁谁跑，没拿到的立刻以退出码 3 退出。
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadServerConfig, parseServerArgs, type ForwardSpec } from "./server-config.ts";
import { openLineLog } from "./server-log.ts";
import { acquireTunnelLock, ALREADY_RUNNING_EXIT } from "./tunnel-lock.ts";
import { startSupervisor, type Supervisor } from "./server-supervisor.ts";
import {
  forwardArgs,
  forwardLabel,
  printableCommands,
  SSH_EXECUTABLE,
  sshArgs,
} from "./server-tunnel.ts";

const USAGE = [
  "用法：",
  "  node tools/tunnel.ts --home <目录>            按 server.json 的 tunnel 段建到边缘的反向隧道（和 forwards 里的本地转发），常驻",
  "  node tools/tunnel.ts --home <目录> --print    只打印拼好的 ssh 命令行（反向隧道一条、每个本地转发一条；钥匙只打路径），什么都不连",
].join("\n");

const seconds = (ms: number): string => `${String(Math.round(ms / 1000))} 秒`;

async function main(): Promise<number> {
  const args = parseServerArgs(process.argv.slice(2), "--print");
  if (!args.ok) {
    console.error(`${args.reason}\n${USAGE}`);
    return 2;
  }
  const loaded = await loadServerConfig(args.home);
  if (!loaded.ok) {
    console.error(
      `server.json 不合法，起不来：\n${loaded.problems.map((problem) => `  · ${problem}`).join("\n")}`,
    );
    return 1;
  }
  const config = loaded.config;
  const tunnel = config.tunnel;
  if (tunnel === undefined) {
    console.log(`server.json 没有 tunnel 段：这一台不建隧道，什么都不做。`);
    return 0;
  }
  if (args.print) {
    for (const line of printableCommands(config)) console.log(line);
    return 0;
  }

  // 拿锁在开日志之前：没拿到的不往 tunnel.log 里写一行（它不是这一个进程的日志）。
  const lock = await acquireTunnelLock(args.home);
  if (lock === undefined) {
    console.error("隧道已经在跑：这个目录下另一个 tunnel.ts 持有锁，这一个不连，退出。");
    return ALREADY_RUNNING_EXIT;
  }

  await mkdir(config.logDir, { recursive: true });
  const tunnelLog = join(config.logDir, "tunnel.log");
  const log = openLineLog(tunnelLog);
  const say = (line: string): void => {
    log.write(line);
    process.stderr.write(`${line}\n`);
  };
  const forwards = tunnel.forwards ?? [];

  /**
   * 一条常驻的 ssh（反向隧道或一条转发）。参数只有拼好的命令行和日志前缀——退避、起不来、退出这些规矩
   * 都在 startSupervisor 里，几条一字不差。前缀空的是反向隧道：它的每一行和 T-0070 时一字不差。
   * 标准输入不给管道（"ignore"）：没有人回答 ssh 的提问，BatchMode 也不许它问；输出直接接日志文件，
   * 守护进程倒了 ssh 还在往同一个文件里写，一个字节都不丢（同 server-log.ts 的口径）。
   */
  const runSsh = (argv: readonly string[], label: string): Supervisor => {
    let sshFd: number | undefined;
    return startSupervisor({
      start: (): ChildProcess => {
        sshFd = openSync(tunnelLog, "a");
        return spawn(SSH_EXECUTABLE, [...argv], {
          stdio: ["ignore", sshFd, sshFd],
          windowsHide: true,
        });
      },
      beforeStart: (attempt) => say(`${label}===== 第 ${String(attempt)} 次连 ssh =====`),
      afterExit: (info) => {
        if (sshFd !== undefined) {
          closeSync(sshFd);
          sshFd = undefined;
        }
        const again = info.retryInMs === null ? "" : `，${seconds(info.retryInMs)}后重连`;
        say(
          info.spawned
            ? `${label}ssh 退出：退出码 ${String(info.code)}，连了 ${seconds(info.uptimeMs)}${again}`
            : `${label}ssh 起不来（PATH 上找不到它？）${again}`,
        );
      },
    });
  };

  // 先写启动行，再起 ssh：startSupervisor 一建就跑 beforeStart，反过来的话「第 1 次连 ssh」会抢在启动行前面。
  say(
    `隧道启动：${tunnelLog}（进程 ${String(process.pid)}），到 ${tunnel.host} 的 ${String(tunnel.port)} 端口`,
  );
  // 没有 forwards 时不写这几行：整份日志和 T-0070 时一字不差。
  for (const forward of forwards) {
    say(
      `${forwardLabel(forward)}本机 127.0.0.1:${String(forward.listenPort)} → 经边缘到 ${forward.targetHost}:${String(forward.targetPort)}`,
    );
  }
  const supervisors = [
    runSsh(sshArgs(tunnel, config.port), ""),
    ...forwards.map((forward: ForwardSpec) =>
      runSsh(forwardArgs(tunnel, forward), forwardLabel(forward)),
    ),
  ];

  let told = 0;
  const onStop =
    (signal: NodeJS.Signals): (() => void) =>
    () => {
      told += 1;
      if (told > 1) {
        say(`又收到 ${signal}：tunnel 直接退出`);
        process.exit(130);
      }
      say(`收到 ${signal}，正在断隧道`);
      // 反向隧道和所有转发一起停；每一条各自等自己的 ssh 退（超时按进程树结束，连它起的子进程一起）。
      for (const one of supervisors) one.stop();
    };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, onStop(signal));
  }

  await Promise.all(supervisors.map((one) => one.done));
  say("隧道已断，tunnel 退出");
  await log.close();
  await lock.release();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`\n  没成：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
