import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import type { LaunchedProcess, ProcessLauncher } from "./shared.ts";
import type { AssistantRecord } from "./repo-assistants.ts";

/**
 * 代理进程的缺省实现（设计 04「进程」）：拉起器、环境白名单。
 * 拆出这个文件只因为铁律 8 的行数上限：监管逻辑在 supervisor.ts / launch.ts，缺省的"怎么起进程"在这里。
 * 定时器的真实现 2026-11-30 原样搬去了 @nexus/timers（设计 06b「定时器小包」）。
 *
 * 2026-12-02 T-0068（设计 04b 待裁点 13）：Windows 上 npm 装的命令行工具是一组垫片（claude、claude.cmd、claude.ps1），
 * PATH 上没有 .exe。spawn 不带 shell 拉不起它——bare 名字回异步的 ENOENT，.cmd 同步抛 EINVAL。现在：
 *   ① 拉起前把 bare 名字经 PATH 和 PATHEXT 解析成全路径（resolveLaunchCommand，异步、不起子进程）；
 *   ② 解析出来是 .cmd 或 .bat 的，经 cmd.exe /d /c 拉起（/d：不跑 AutoRun，它会往标准输出吐东西、搅坏线协议）。
 * 参数由这里自己加引号后整行交给 cmd（windowsVerbatimArguments）：外层一对引号给 cmd 的 /s 规则剥，里面是
 * C 运行时的规则——空串、空格、双引号、& < > % 都原样到达（设计 04b 实测记录 L）。
 */

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** Windows 上按 PATHEXT 试的扩展名（缺省和 cmd.exe 一样）；别的平台只有「没有扩展名」这一种。 */
function pathExts(): string[] {
  if (process.platform !== "win32") return [""];
  return (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext !== "");
}

/**
 * 一个可执行文件经 PATH 和 PATHEXT 解析出来的全路径；找不到回 undefined。
 * 带路径分隔符的按字面找。纯文件系统检查，不起子进程：助手可用性（A-07）和拉起前的解析共用它。
 */
export async function resolveExecutable(executable: string): Promise<string | undefined> {
  if (executable === "") return undefined;
  if (/[\\/]/.test(executable)) return (await exists(executable)) ? executable : undefined;
  const separator = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH ?? "").split(separator)) {
    if (dir === "") continue;
    for (const ext of pathExts()) {
      const candidate = join(dir, `${executable}${ext}`);
      if (await exists(candidate)) return candidate;
    }
  }
  return undefined;
}

const isBatchFile = (path: string): boolean => /\.(cmd|bat)$/i.test(path);

/** cmd.exe 的位置：优先 ComSpec（通常是 System32 下的那个），给全路径是为了不去当前目录里找。 */
function cmdExe(): string {
  const comSpec = process.env.ComSpec ?? process.env.COMSPEC;
  if (comSpec !== undefined && comSpec !== "") return comSpec;
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  return systemRoot === undefined ? "cmd.exe" : join(systemRoot, "System32", "cmd.exe");
}

const CMD_SPECIAL = /[ \t"&<>()@^|%!]/;

/**
 * 一个参数按 C 运行时的规则加引号（libuv 同款）：引号前反斜杠加倍、引号写成 \"、收尾引号前的反斜杠加倍。
 * 比 libuv 多引一层：带 cmd 元字符（& < > ( ) @ ^ | % !）的参数也加引号——不加的话 cmd 会把它们当命令分隔符。
 */
function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !CMD_SPECIAL.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    out += "\\".repeat(backslashes) + ch;
    backslashes = 0;
  }
  out += "\\".repeat(backslashes * 2) + '"';
  return out;
}

/** Windows 上强杀整棵进程树（助手的命令行带子进程，只杀直系会留孙子）。 */
function killTree(pid: number | undefined): Promise<void> {
  if (pid === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
  });
}

/**
 * 拉起之前把命令行翻成拉起器认的样子（2026-12-02 T-0068）：Windows 上 bare 名字经 PATH 和 PATHEXT 解析成全路径，
 * 其余平台原样（spawn 自己搜 PATH）。解析不出来也原样——拉起器按「进程拉不起来」处理，原因进日志。
 */
export async function resolveLaunchCommand(command: readonly string[]): Promise<readonly string[]> {
  if (process.platform !== "win32" || command.length === 0) return command;
  const executable = command[0] ?? "";
  if (executable === "" || /[\\/]/.test(executable)) return command;
  const resolved = await resolveExecutable(executable);
  return resolved === undefined ? command : [resolved, ...command.slice(1)];
}

/** 缺省的拉起器：spawn，detached: false（进程是平台的孩子，A-64 的对账才成立）。 */
export function createSpawnLauncher(): ProcessLauncher {
  return ({ command, env, cwd }) => {
    const executable = command[0];
    if (executable === undefined) throw new Error("助手的 command 是空的");
    const args = command.slice(1);
    // 经 cmd.exe 的垫片：整行自己加引号，外层再包一对给 cmd 的 /s 规则剥掉（见文件头注）。
    const viaCmd = process.platform === "win32" && isBatchFile(executable);
    const line = viaCmd ? [executable, ...args].map(quoteWindowsArg).join(" ") : "";
    const child = viaCmd
      ? spawn(cmdExe(), ["/d", "/s", "/c", `"${line}"`], {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: false,
          windowsHide: true,
          windowsVerbatimArguments: true,
        })
      : spawn(executable, args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: false,
          // 后端不挂在控制台上，别让每个代理都闪一个窗口。
          windowsHide: true,
        });
    let exited: { code: number | null; error?: Error } | undefined;
    const callbacks: Array<(code: number | null, error?: Error) => void> = [];
    child.on("exit", (code) => {
      exited = { code };
      for (const callback of callbacks.splice(0)) callback(code);
    });
    // 拉不起来（可执行文件不在、没有权限）：spawn 回的是异步的 error 事件、没有 exit——不接就是未捕获异常，
    // 后端整个挂掉（设计 04b 待裁点 13 实弹）。按「进程退出了、退出码 null」处理，原因随回调带出去（2026-12-02 T-0067）。
    child.on("error", (error) => {
      if (exited !== undefined) return;
      exited = { code: null, error };
      for (const callback of callbacks.splice(0)) callback(null, error);
    });
    const proc: LaunchedProcess = {
      pid: child.pid,
      stdout: child.stdout,
      stderr: child.stderr,
      writeLine(lineToWrite) {
        // 进程死了写不进去：抛 EPIPE，调用方接住按「没投出去」处理（A-23）。
        child.stdin?.write(`${lineToWrite}\n`);
      },
      onExit(callback) {
        if (exited !== undefined) {
          callback(exited.code, exited.error);
          return;
        }
        callbacks.push(callback);
      },
      requestExit() {
        // 经 cmd.exe 起的：直系是 cmd.exe，只杀它，垫片拉起的真进程就成了孤儿（还占着工作目录）。整棵树一起收，
        // 和 Windows 上直拉时「终止无从商量、直接落」是同一个意思。
        if (viaCmd) {
          void killTree(child.pid);
          return;
        }
        child.kill();
      },
      async forceKill() {
        if (process.platform === "win32" && child.pid !== undefined) {
          await killTree(child.pid);
          return;
        }
        child.kill("SIGKILL");
      },
    };
    return proc;
  };
}

/**
 * 代理进程的环境是白名单（规格 A-26）：操作系统的最小集，加平台给的三样，再加助手配置自己声明的 env
 * 和按名字透传的 envNames（2026-12-02 T-0067，设计 04b 待裁点 1）。process.env 不整包传——旧系统把数据库连接串传给了助手。
 * 2026-12-02 T-0068：Windows 上多带 USERPROFILE（设计 04b 建议：Claude Code 的配置目录按它找，和 POSIX 的 HOME 对称）。
 */
const OS_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "TEMP",
  "TMP",
  "HOME",
  "TMPDIR",
] as const;

export function buildAgentEnv(input: {
  sessionId: string;
  credential: string;
  apiBase: string;
  assistant: Pick<AssistantRecord, "env" | "envNames">;
  /** 平台进程自己的环境：按名字透传从这里取值。缺省 process.env；测试换一份干净的。 */
  platformEnv?: NodeJS.ProcessEnv;
  /** 按名字透传里有名字在平台环境里取不到时叫一声（只有名字，没有值——值本来就没有）。缺省不记。 */
  warn?(info: Record<string, unknown>, message: string): void;
}): NodeJS.ProcessEnv {
  const platform = input.platformEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  const keys: readonly string[] =
    process.platform === "win32" ? [...OS_ENV_KEYS, "USERPROFILE"] : OS_ENV_KEYS;
  for (const key of keys) {
    const value = platform[key];
    if (value !== undefined) env[key] = value;
  }
  env.NEXUS_SESSION_CREDENTIAL = input.credential;
  env.NEXUS_SESSION_ID = input.sessionId;
  env.NEXUS_API_BASE = input.apiBase;
  // 平台给的三样先放：助手声明的、透传的都不许盖它（规则层已拒 NEXUS_ 开头的名字；这里是第二道）。
  const extra: Record<string, string> = {};
  Object.assign(extra, input.assistant.env);
  const names = (input.assistant.envNames as string[] | undefined) ?? [];
  const missing: string[] = [];
  for (const name of names) {
    const value = platform[name];
    // 取不到的跳过并记一行警告（设计 04b「适配器的接缝」环境一节）。
    if (value === undefined) missing.push(name);
    else extra[name] = value;
  }
  if (missing.length > 0)
    input.warn?.(
      { sessionId: input.sessionId, names: missing },
      "按名字透传的环境变量在平台的环境里找不到，跳过了",
    );
  for (const [key, value] of Object.entries(extra)) {
    if (!key.startsWith("NEXUS_")) env[key] = value;
  }
  return env;
}
