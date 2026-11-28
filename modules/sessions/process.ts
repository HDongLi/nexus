import { execFile, spawn } from "node:child_process";
import type { AssistantConfig, LaunchedProcess, ProcessLauncher, Timers } from "./shared.ts";

/**
 * 代理进程的缺省实现（设计 04「进程」）：定时器、拉起器、环境白名单。
 * 拆出这个文件只因为铁律 8 的行数上限：监管逻辑在 supervisor.ts，缺省的"怎么起进程"在这里。
 */

/** 缺省的定时器：真 setTimeout，每一个都 unref——定时器不许自己吊住平台进程。 */
export function createRealTimers(): Timers {
  const live = new Map<number, NodeJS.Timeout>();
  let counter = 0;
  return {
    set(callback, delayMs) {
      counter += 1;
      const id = counter;
      const timer = setTimeout(() => {
        live.delete(id);
        callback();
      }, delayMs);
      timer.unref();
      live.set(id, timer);
      return { id };
    },
    clear(handle) {
      const timer = live.get(handle.id);
      if (timer !== undefined) {
        clearTimeout(timer);
        live.delete(handle.id);
      }
    },
  };
}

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
    let exited: { code: number | null } | undefined;
    const callbacks: Array<(code: number | null) => void> = [];
    child.on("exit", (code) => {
      exited = { code };
      for (const callback of callbacks.splice(0)) callback(code);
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
          callback(exited.code);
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
 * 代理进程的环境是白名单（规格 A-26）：操作系统的最小集，加平台给的三样，再加助手配置自己声明的 env。
 * process.env 不整包传——旧系统把数据库连接串传给了助手。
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
  assistant: AssistantConfig;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of OS_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.NEXUS_SESSION_CREDENTIAL = input.credential;
  env.NEXUS_SESSION_ID = input.sessionId;
  env.NEXUS_API_BASE = input.apiBase;
  if (input.assistant.env !== undefined) Object.assign(env, input.assistant.env);
  return env;
}
