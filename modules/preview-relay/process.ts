import { spawn } from "node:child_process";
import { join } from "node:path";
import { createRotatingLogWriter } from "./process-log.ts";
import type { PreviewLaunchedProcess, PreviewLauncher, PreviewLaunchSpec } from "./shared.ts";

/**
 * 预览子进程环境白名单与跨平台整组/整树终止（PR-04、PR-10、PR-11，2026-12-07；2026-12-12 Linux CI #131 加固）。
 * 严守 AGENTS.md 铁律 10 与 2026-12-03 / 2026-12-12 实弹教训：零 *Sync 调用；stdout/stderr 首毫秒持续消费防死锁；
 * POSIX 进程组 SIGTERM -> SIGKILL 且必须等整个 -pid 进程组归零（ESRCH）才算落定；Windows taskkill /PID /T /F 连树收齐。
 */

export {
  PREVIEW_LOG_MAX_FILE_BYTES,
  createRotatingLogWriter,
  readPreviewLog,
  redactLogText,
  type RotatingLogWriter,
} from "./process-log.ts";

export const FORCE_KILL_WAIT_MS = 2_000;
const POSIX_GROUP_POLL_MS = 10;

export const PREVIEW_OS_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
] as const;

/**
 * 构造白名单预览环境变量（PR-10）：仅最小 OS 变量 + NODE_ENV=development + 5 项标准预览变量，
 * 绝不透传平台 process.env（DATABASE_URL、OIDC/安检密钥等），零工程专名环境变量。
 */
export function buildPreviewEnv(input: {
  port: number;
  slug: string;
  dataRoot: string;
  platformEnv?: NodeJS.ProcessEnv | undefined;
}): NodeJS.ProcessEnv {
  const platform = input.platformEnv ?? process.env;
  const upperMap = new Map<string, string>();
  for (const [key, value] of Object.entries(platform)) {
    if (value !== undefined) upperMap.set(key.toUpperCase(), value);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of PREVIEW_OS_ENV_KEYS) {
    const value = platform[key] ?? upperMap.get(key);
    if (value !== undefined) env[key] = value;
  }
  env.NODE_ENV = "development";
  env.PORT = String(input.port);
  env.HOST = "127.0.0.1";
  env.NEXUS_PREVIEW_PORT = String(input.port);
  env.NEXUS_PREVIEW_BASE_PATH = `/preview/${input.slug}`;
  env.NEXUS_DATA_ROOT = input.dataRoot;
  return env;
}

function cmdExe(): string {
  const comSpec = process.env.ComSpec ?? process.env.COMSPEC;
  if (comSpec !== undefined && comSpec !== "") return comSpec;
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  return systemRoot === undefined ? "cmd.exe" : join(systemRoot, "System32", "cmd.exe");
}

function waitUnref(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * 探测 POSIX 进程组 `-pgid` 是否仍有存活成员（2026-12-12 Linux CI #131 实弹修复）：
 * Ubuntu `/bin/sh`（dash）执行 `sh -c "<cmd>"` 时一律 fork 子进程而不隐式 exec，复合命令或包管理器包装脚本亦同；
 * 发 SIGTERM 到 `-pgid` 后外层 dash 会在 < 1ms 内先以 SIG_DFL 退出，而真正的预览 node 进程仍在跑异步
 * `server.close()`（甚至忽略 SIGTERM）并占着监听端口。必须以 `kill(-pgid, 0)` 报 ESRCH 确认整组清空。
 */
function isPosixGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function killPosixGroup(pid: number, signal: "SIGTERM" | "SIGKILL", fallback: () => void): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      fallback();
    } catch {
      // 进程已退出，忽略 ESRCH。
    }
  }
}

function killWindowsTree(pid: number, fallback: () => void): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      if (!ok) {
        try {
          fallback();
        } catch {
          // 进程已退出。
        }
      }
      resolve();
    };
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.once("error", () => finish(false));
    killer.once("exit", (code) => finish(code === 0));
  });
}

/** 默认跨平台预览进程拉起器（POSIX 进程组整组排空 + Windows taskkill /T /F；认 exit 不认 close）。 */
export function createDefaultPreviewLauncher(): PreviewLauncher {
  return async (spec: PreviewLaunchSpec): Promise<PreviewLaunchedProcess> => {
    const writer = createRotatingLogWriter(spec.logPath);
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn(cmdExe(), ["/d", "/s", "/c", spec.command], {
          cwd: spec.cwd,
          env: spec.env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: false,
          windowsHide: true,
        })
      : spawn("sh", ["-c", spec.command], {
          cwd: spec.cwd,
          env: spec.env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
          windowsHide: true,
        });

    // 首毫秒起持续消费标准输出与标准错误，杜绝管道满卡死子进程（PR-10）。
    child.stdout?.on("data", (chunk: Buffer) => writer.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => writer.write(chunk));

    let settled = false;
    let groupSettled = isWin;
    const checkGroupAlive = (): boolean => {
      if (groupSettled || child.pid === undefined) return false;
      if (!isPosixGroupAlive(child.pid)) {
        groupSettled = true;
        return false;
      }
      return true;
    };

    // 退出认 exit 不认 close：孙进程握着管道时 close 可能永远不来（AGENTS.md 2026-12-03 教训）。
    const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>(
      (resolve) => {
        child.once("exit", (code, signal) => {
          settled = true;
          checkGroupAlive();
          resolve({ code, signal: signal ?? null });
        });
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          groupSettled = true;
          resolve({ code: null, signal: null, error });
        });
      },
    );

    const waitPosixExitUntil = async (
      getDeadline: () => number,
      onWakeHook?: (wake: () => void) => void,
    ): Promise<boolean> => {
      while (!settled || checkGroupAlive()) {
        const remaining = getDeadline() - Date.now();
        if (remaining <= 0) return false;
        const stepMs = settled ? Math.min(POSIX_GROUP_POLL_MS, remaining) : remaining;
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, stepMs);
          timer.unref();
          onWakeHook?.(finish);
          if (!settled) {
            void exited.then(finish);
          }
        });
      }
      return true;
    };

    let stopping: Promise<void> | undefined;
    let inGracePhase = false;
    let graceDeadline = Number.POSITIVE_INFINITY;
    let nextForceWaitMs = FORCE_KILL_WAIT_MS;
    let wakeGrace: (() => void) | undefined;

    return {
      pid: child.pid,
      exited,
      flushLog: () => writer.flush(),
      stop(graceMs = 5_000, forceKillWaitMs = FORCE_KILL_WAIT_MS) {
        if (stopping !== undefined) {
          // 2026-12-10 PR-10/16：关停期间若对已在途的 SIGTERM 提出更短宽限，立即紧缩计时器确保总帽内完成 SIGKILL。
          nextForceWaitMs = Math.min(nextForceWaitMs, forceKillWaitMs);
          const tightened = Date.now() + Math.max(0, graceMs);
          if (inGracePhase && tightened < graceDeadline) {
            graceDeadline = tightened;
            wakeGrace?.();
          }
          return stopping;
        }
        nextForceWaitMs = forceKillWaitMs;
        stopping = (async () => {
          if (child.pid === undefined) {
            await writer.flush();
            return;
          }
          const pid = child.pid;
          if (isWin) {
            if (!settled && child.exitCode === null) {
              const treeKilled = killWindowsTree(pid, () => child.kill("SIGKILL"));
              const wait = waitUnref(Math.max(graceMs, nextForceWaitMs));
              await Promise.race([Promise.all([exited, treeKilled]), wait.promise]);
              wait.cancel();
            }
            await writer.flush();
            return;
          }

          // 2026-12-12 Linux CI #131：即便外层 sh 已先退（settled=true），只要 -pid 进程组仍有子孙存活就必须继续收齐。
          if (settled && !checkGroupAlive()) {
            await writer.flush();
            return;
          }
          killPosixGroup(pid, "SIGTERM", () => child.kill("SIGTERM"));
          inGracePhase = true;
          graceDeadline = Date.now() + Math.max(0, graceMs);
          await waitPosixExitUntil(
            () => graceDeadline,
            (wake) => {
              wakeGrace = wake;
            },
          );
          inGracePhase = false;
          wakeGrace = undefined;

          if (!settled || checkGroupAlive()) {
            killPosixGroup(pid, "SIGKILL", () => child.kill("SIGKILL"));
            const hardDeadline = Date.now() + Math.max(0, nextForceWaitMs);
            await waitPosixExitUntil(() => hardDeadline);
          }
          await writer.flush();
        })();
        return stopping;
      },
    };
  };
}
