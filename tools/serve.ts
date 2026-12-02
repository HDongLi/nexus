// 平台后端的正式起法（T-0070，2026-12-02）：
//   node tools/serve.ts --home <目录> [--print-env]
// 读 <目录>\server.json，给后端设好环境，拉起 apps/api/src/main.ts（同 apps/api/package.json 的 start），守着它：
// 它自己退了就隔几秒再拉（5 秒起翻倍、60 秒封顶、跑满 30 秒复位）；收到 Ctrl+C 就把它一起收掉再退出。
// 算法和校验在 server-config.ts、server-supervisor.ts（带单元测试）；这里只认参数、接日志、装信号。
// server.json 有 tunnel 段时顺手盯着隧道（T-0080，2026-12-03）：每一拍探一次锁，没人持有就把 tunnel.ts 拉起来——
// 开机后任务计划那一条不一定起（2026-12-03 实弹），后端回来了隧道就得跟着回来。循环在 serve-tunnel.ts。
// 收尾只挂在信号上（SIGINT、SIGTERM、SIGHUP），不挂「标准输入关闭」：任务计划底下标准输入不是一条真的流，
// 挂上它有开机就读到 EOF、当场退出的风险（2026-12-02 实现定下）。
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { backendEnv, loadServerConfig, parseServerArgs } from "./server-config.ts";
import { openLineLog, rotateLog } from "./server-log.ts";
import { PROBE_MS, startTunnelKeeper } from "./serve-tunnel.ts";
import { startSupervisor } from "./server-supervisor.ts";
import { portFree } from "./trial-procs.ts";

const ROOT = join(import.meta.dirname, "..");
const API_DIR = join(ROOT, "apps", "api");
const API_MAIN = join(API_DIR, "src", "main.ts");

const USAGE = [
  "用法：",
  "  node tools/serve.ts --home <目录>               读 <目录>\\server.json，拉起后端并常驻",
  "  node tools/serve.ts --home <目录> --print-env   只打印给后端的环境变量的名字（不打值）",
].join("\n");

const seconds = (ms: number): string => `${String(Math.round(ms / 1000))} 秒`;

async function fileExists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

async function main(): Promise<number> {
  const args = parseServerArgs(process.argv.slice(2), "--print-env");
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
  const env = backendEnv(config, process.env);

  if (args.print) {
    // 带 * 的是这里按 server.json 设的；其余的是从本进程的环境继承给后端的。
    const managed = new Set(Object.keys(backendEnv(config, {})));
    for (const name of Object.keys(env).sort()) console.log(managed.has(name) ? `${name} *` : name);
    return 0;
  }
  if (!(await fileExists(API_MAIN))) {
    console.error(`代码检出里没有 ${API_MAIN}：这个脚本要从代码检出的 tools 目录里运行。`);
    return 1;
  }
  await mkdir(config.dataDir, { recursive: true });
  await mkdir(config.logDir, { recursive: true });
  const apiLog = join(config.logDir, "api.log");
  const serveLog = join(config.logDir, "serve.log");
  const log = openLineLog(serveLog);
  // 自己说的话同时写文件和标准错误：在终端里手跑时看得见，任务计划底下标准错误没人看也不碍事。
  const say = (line: string): void => {
    log.write(line);
    process.stderr.write(`${line}\n`);
  };
  say(
    `serve 启动：端口 ${String(config.port)}，数据目录 ${config.dataDir}，后端日志 ${apiLog}（进程 ${String(process.pid)}）`,
  );
  if (!(await portFree(config.port))) {
    say(
      `端口 ${String(config.port)} 现在被占着：多半是另一个实例在跑。后端会监听失败，serve 会一直按退避重试。`,
    );
  }

  let apiFd: number | undefined;
  const supervisor = startSupervisor({
    start: (): ChildProcess => {
      // 文件描述符直接交给子进程追加写：守护进程自己倒了，后端照写不误，一个字节不丢。
      apiFd = openSync(apiLog, "a");
      return spawn(process.execPath, [API_MAIN], {
        cwd: API_DIR,
        env,
        stdio: ["ignore", apiFd, apiFd],
        windowsHide: true,
      });
    },
    beforeStart: async (attempt) => {
      say(`===== 第 ${String(attempt)} 次起后端 =====`);
      if (await rotateLog(apiLog)) say(`${apiLog} 超过 50MB，旧的转成了 ${apiLog}.1`);
    },
    afterExit: (info) => {
      if (apiFd !== undefined) {
        closeSync(apiFd);
        apiFd = undefined;
      }
      const again = info.retryInMs === null ? "" : `，${seconds(info.retryInMs)}后再拉`;
      say(
        info.spawned
          ? `后端退出：退出码 ${String(info.code)}，活了 ${seconds(info.uptimeMs)}${again}`
          : `后端起不来（${info.code === null ? "spawn 失败" : `错误码 ${String(info.code)}`}）${again}`,
      );
    },
  });

  // 任务计划里那一条隧道留着当兜底，谁先拿到锁谁跑（见 serve-tunnel.ts 的头注）。
  const keeper =
    config.tunnel === undefined
      ? undefined
      : startTunnelKeeper({ home: config.home, logFile: serveLog, say });
  if (keeper !== undefined)
    say(`serve 顺手盯着隧道：每 ${String(PROBE_MS / 1000)} 秒探一次锁，没人持有就拉 tunnel.ts`);

  let told = 0;
  const onStop =
    (signal: NodeJS.Signals): (() => void) =>
    () => {
      told += 1;
      // 第二次不等了：同一个控制台里的 Ctrl+C 后端自己也收到了，它最多 30 秒后强制退出，这里不必陪它。
      if (told > 1) {
        say(`又收到 ${signal}：serve 直接退出，后端按它自己的收尾退出`);
        process.exit(130);
      }
      say(`收到 ${signal}，正在停后端`);
      supervisor.stop();
      void keeper?.stop();
    };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, onStop(signal));
  }

  await supervisor.done;
  if (keeper !== undefined) await keeper.done;
  say("serve 已停");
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
