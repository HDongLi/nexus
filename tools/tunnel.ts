// 到边缘的反向隧道（T-0070，2026-12-02）：
//   node tools/tunnel.ts --home <目录> [--print]
// 按 server.json 的 tunnel 段拼 ssh -N -R 并常驻：断了按退避重连（5 秒起翻倍、60 秒封顶、连上跑满 30 秒复位）。
// 没有 tunnel 段就什么都不做、退出码 0：这一台不对外，任务计划里那一条照样可以注册。
// 拼命令在 server-tunnel.ts、常驻在 server-supervisor.ts（都带单元测试）；这里只认参数、接日志、装信号。
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadServerConfig, parseServerArgs } from "./server-config.ts";
import { openLineLog } from "./server-log.ts";
import { startSupervisor } from "./server-supervisor.ts";
import { printableCommand, SSH_EXECUTABLE, sshArgs } from "./server-tunnel.ts";

const USAGE = [
  "用法：",
  "  node tools/tunnel.ts --home <目录>            按 server.json 的 tunnel 段建到边缘的反向隧道，常驻",
  "  node tools/tunnel.ts --home <目录> --print    只打印拼好的 ssh 命令行（钥匙只打路径），什么都不连",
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
  if (config.tunnel === undefined) {
    console.log(`server.json 没有 tunnel 段：这一台不建隧道，什么都不做。`);
    return 0;
  }
  if (args.print) {
    console.log(printableCommand(config.tunnel, config.port));
    return 0;
  }

  await mkdir(config.logDir, { recursive: true });
  const tunnelLog = join(config.logDir, "tunnel.log");
  const log = openLineLog(tunnelLog);
  const say = (line: string): void => {
    log.write(line);
    process.stderr.write(`${line}\n`);
  };
  const sshArgsForThis = sshArgs(config.tunnel, config.port);
  say(
    `隧道启动：${tunnelLog}（进程 ${String(process.pid)}），到 ${config.tunnel.host} 的 ${String(config.tunnel.port)} 端口`,
  );

  let sshFd: number | undefined;
  const supervisor = startSupervisor({
    start: (): ChildProcess => {
      sshFd = openSync(tunnelLog, "a");
      return spawn(SSH_EXECUTABLE, sshArgsForThis, {
        stdio: ["ignore", sshFd, sshFd],
        windowsHide: true,
      });
    },
    beforeStart: (attempt) => say(`===== 第 ${String(attempt)} 次连 ssh =====`),
    afterExit: (info) => {
      if (sshFd !== undefined) {
        closeSync(sshFd);
        sshFd = undefined;
      }
      const again = info.retryInMs === null ? "" : `，${seconds(info.retryInMs)}后重连`;
      say(
        info.spawned
          ? `ssh 退出：退出码 ${String(info.code)}，连了 ${seconds(info.uptimeMs)}${again}`
          : `ssh 起不来（PATH 上找不到它？）${again}`,
      );
    },
  });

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
      supervisor.stop();
    };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, onStop(signal));
  }

  await supervisor.done;
  say("隧道已断，tunnel 退出");
  await log.close();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`\n  没成：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
