// 试用启动器的命令行和几个路径的算法（T-0057，2026-11-30）。纯函数，单元测试表驱动。
import { join, resolve } from "node:path";

/** 四个动作：起服务（缺省）、停服务、重置 admin 的口令、空跑（只打印将给的环境变量和模式）。 */
export type Command = "start" | "stop" | "reset-password" | "dry-run";

export const USAGE = [
  "用法：",
  "  node tools/trial.ts              起服务（start.bat 双击的就是这个）",
  "  node tools/trial.ts --stop       停服务（stop.bat）",
  "  node tools/trial.ts --reset-password   给 admin 换一个新口令（服务要先停掉）",
  "  node tools/trial.ts --dry-run    只打印模式和将给服务的环境变量，什么都不起",
].join("\n");

const COMMANDS: ReadonlyArray<[Command, readonly string[]]> = [
  ["stop", ["--stop", "stop"]],
  ["reset-password", ["--reset-password", "reset-password"]],
  ["dry-run", ["--dry-run", "dry-run"]],
  ["start", ["start"]],
];

/** 认命令行：不带参数就是起服务；带 `--` 前缀和不带的写法都认。别的都是用法不对。 */
export function parseCommand(
  argv: readonly string[],
): { ok: true; command: Command } | { ok: false; reason: string } {
  const [first, ...rest] = argv;
  if (rest.length > 0) return { ok: false, reason: `参数太多：${argv.join(" ")}` };
  if (first === undefined) return { ok: true, command: "start" };
  const hit = COMMANDS.find(([, spellings]) => spellings.includes(first));
  return hit === undefined
    ? { ok: false, reason: `不认识的参数：${first}` }
    : { ok: true, command: hit[0] };
}

/**
 * 数据目录：设了 DATA_DIR 就用它（相对路径按 apps/api 算，和在那里跑 `node src/main.ts` 一个意思，
 * 因为 tools/dev.ts 就是在那个目录下起后端的）；不设就是 apps/api/.data（README「跑起来」说的那一个）。
 * 一律回绝对路径：启动器自己不在 apps/api 下，建号和起服务两头要的是同一个地方。
 */
export function resolveDataDir(env: NodeJS.ProcessEnv, root: string): string {
  const apiDir = join(root, "apps", "api");
  const given = env.DATA_DIR;
  return given === undefined || given === "" ? join(apiDir, ".data") : resolve(apiDir, given);
}

/** 工程裸仓的根：设了 PROJECTS_ROOT 就用它，不设是 <数据目录>/projects（配置的缺省值）。 */
export function resolveProjectsRoot(env: NodeJS.ProcessEnv, dataDir: string, root: string): string {
  const given = env.PROJECTS_ROOT;
  return given === undefined || given === ""
    ? join(dataDir, "projects")
    : resolve(join(root, "apps", "api"), given);
}
