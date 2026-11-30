// 试用启动器的入口（T-0057，2026-11-30）：start.bat、stop.bat、start.sh 调的就是这一个文件。
//   不带参数            起服务：装依赖（没装才装）、首次启动建管理员并只显示一次口令、起服务、显示地址、开浏览器、
//                       首次启动灌一遍演示数据，等 Ctrl+C 或关窗
//   --stop              停服务：只收启动器自己起的两个端口上的进程树
//   --reset-password    服务停着的时候给 admin 换一个新口令，同样只显示一次
//   --dry-run           空跑：只打印模式和将给服务的环境变量
// 口令纪律：随机生成，只在窗口里显示一次；不进命令行参数、日志、任何文件。
// 各段正文分在 trial-*.ts：纯函数带单元测试（trial.test.ts），这里只认参数、分发、把没接住的错说成人话。
import { join } from "node:path";
import { parseCommand, resolveDataDir, USAGE } from "./trial-cli.ts";
import { dryRun, resetPasswordFlow } from "./trial-maintenance.ts";
import { startTrial } from "./trial-start.ts";
import { stopTrial } from "./trial-stop.ts";

const ROOT = join(import.meta.dirname, "..");

async function main(): Promise<number> {
  const parsed = parseCommand(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`${parsed.reason}\n${USAGE}`);
    return 2;
  }
  switch (parsed.command) {
    case "start":
      return startTrial(ROOT);
    case "stop":
      return stopTrial(ROOT, resolveDataDir(process.env, ROOT), { log: console.log });
    case "reset-password":
      return resetPasswordFlow(ROOT);
    case "dry-run":
      return dryRun(ROOT);
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`\n  没成：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
