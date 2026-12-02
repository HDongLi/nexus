import { execFile, spawn } from "node:child_process";
import type { LaunchedProcess, ProcessLauncher } from "./shared.ts";
import type { AssistantRecord } from "./repo-assistants.ts";

/**
 * 代理进程的缺省实现（设计 04「进程」）：拉起器、环境白名单。
 * 拆出这个文件只因为铁律 8 的行数上限：监管逻辑在 supervisor.ts，缺省的"怎么起进程"在这里。
 * 定时器的真实现 2026-11-30 原样搬去了 @nexus/timers（设计 06b「定时器小包」）。
 */

/** 缺省的拉起器：spawn，detached: false（进程是平台的孩子，A-64 的对账才成立）。 */
export function createSpawnLauncher(): ProcessLauncher {
  return ({ command, env, cwd }) => {
    const executable = command[0];
    if (executable === undefined) throw new Error("助手的 command 是空的");
    const child = spawn(executable, command.slice(1), {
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
      writeLine(line) {
        // 进程死了写不进去：抛 EPIPE，调用方接住按「没投出去」处理（A-23）。
        child.stdin?.write(`${line}\n`);
      },
      onExit(callback) {
        if (exited !== undefined) {
          callback(exited.code, exited.error);
          return;
        }
        callbacks.push(callback);
      },
      requestExit() {
        child.kill();
      },
      async forceKill() {
        if (process.platform === "win32" && child.pid !== undefined) {
          // 助手的命令行是带子进程的进程树，只杀直系会留孙子（设计 04「进程」）。
          await new Promise<void>((resolve) => {
            execFile(
              "taskkill",
              ["/PID", String(child.pid), "/T", "/F"],
              { windowsHide: true },
              () => resolve(),
            );
          });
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
  for (const key of OS_ENV_KEYS) {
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
