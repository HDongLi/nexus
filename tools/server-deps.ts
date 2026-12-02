// 在服务器上装依赖（T-0070 续，2026-12-02）：node tools/server-deps.ts --home <目录>
// 由任务计划 nexus2-install 按需运行（server-tasks.ts deps），以服务账户的身份。为什么不直接 pnpm install：
// SSH 登录的会话里，这台 Windows 上的普通账户读不了自己建的目录联接（错误 448），pnpm 装到一半就倒；
// 任务计划那种登录的会话里读得了（2026-12-02 真机实测）。所以装依赖要经任务计划走一遍，不找管理员。
// 输出写 <logDir>\install.log：每次重写，最后一行 EXIT=<退出码>；等它跑完的人只认这一行（server-deps-locate.ts）。
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadServerConfig, parseServerArgs } from "./server-config.ts";
import { EXIT_LINE, findPnpm, INSTALL_LOG, pnpmCandidates } from "./server-deps-locate.ts";

const ROOT = join(import.meta.dirname, "..");
const USAGE = "用法：node tools/server-deps.ts --home <目录>（一般由 server-tasks.ts deps 代跑）";

async function main(): Promise<number> {
  const args = parseServerArgs(process.argv.slice(2), "--print-env");
  if (!args.ok) {
    console.error(`${args.reason}\n${USAGE}`);
    return 2;
  }
  const loaded = await loadServerConfig(args.home);
  if (!loaded.ok) {
    console.error(
      `server.json 不合法：\n${loaded.problems.map((problem) => `  · ${problem}`).join("\n")}`,
    );
    return 1;
  }
  await mkdir(loaded.config.logDir, { recursive: true });
  const log = createWriteStream(join(loaded.config.logDir, INSTALL_LOG), { flags: "w" });
  const say = (line: string): void => {
    log.write(`${line}\n`);
    process.stdout.write(`${line}\n`);
  };
  say(
    `${new Date().toISOString()} 在 ${ROOT} 装依赖，以 ${process.env.USERDOMAIN ?? ""}\\${process.env.USERNAME ?? ""}`,
  );
  const pnpm = await findPnpm(process.env, process.execPath);
  if (pnpm === undefined) {
    say(`找不到 pnpm（找过：${pnpmCandidates(process.env, process.execPath).join("、")}）`);
    say("以服务账户装一次：npm install -g pnpm@12，或用 pnpm 的独立安装脚本并设 PNPM_HOME。");
    say(`${EXIT_LINE}127`);
    await new Promise<void>((resolve) => log.end(() => resolve()));
    return 127;
  }
  say(`用 ${pnpm}`);
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(pnpm, ["install", "--frozen-lockfile"], { cwd: ROOT, windowsHide: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // pnpm 自己的话整段转交给日志，不逐行加时间戳（进度条会刷屏）。
    child.stdout.on("data", (chunk: string) => {
      log.write(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      log.write(chunk);
      process.stderr.write(chunk);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      say(`pnpm 起不来：${err.message}`);
      resolve(126);
    });
    child.on("close", (exit) => resolve(exit));
  });
  say(`${EXIT_LINE}${code === null ? "1" : String(code)}`);
  await new Promise<void>((resolve) => log.end(() => resolve()));
  return code === null ? 1 : code;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`\n  没成：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
