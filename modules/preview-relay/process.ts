import { spawn } from "node:child_process";
import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { PreviewLogTailView } from "./schemas.ts";
import type { PreviewLaunchedProcess, PreviewLauncher, PreviewLaunchSpec } from "./shared.ts";

/**
 * 预览子进程环境白名单、跨平台整树终止、旋转日志写入与异步脱敏尾读（PR-04、PR-10、PR-11，2026-12-07）。
 * 严守 AGENTS.md 铁律 10 与 2026-12-03 实弹教训：零 *Sync 调用；stdout/stderr 首毫秒持续消费防死锁；
 * POSIX 进程组 SIGTERM -> SIGKILL、Windows taskkill /PID /T /F 连树收；退出认 exit 不认 close。
 */

export const PREVIEW_LOG_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_LOG_BYTES = 4 * 1024 * 1024;
export const FORCE_KILL_WAIT_MS = 2_000;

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

export interface RotatingLogWriter {
  write(chunk: Buffer | string): void;
  flush(): Promise<void>;
}

/**
 * 异步旋转日志写入器：单份上限 2 MiB，超限轮转至 `<path>.1`；全程异步，写入串行化防乱序。
 * 待写队列超过 4 MiB 时丢弃超额段防止慢盘下内存暴涨，同时持续抽干子进程管道不阻塞。
 */
export function createRotatingLogWriter(
  logPath: string,
  maxFileBytes = PREVIEW_LOG_MAX_FILE_BYTES,
): RotatingLogWriter {
  let chain: Promise<void> = Promise.resolve();
  let initialized = false;
  let currentSize = 0;
  let pendingBytes = 0;
  let droppedNotice = false;

  const ensureInit = async (): Promise<void> => {
    if (initialized) return;
    initialized = true;
    await mkdir(dirname(logPath), { recursive: true });
    const info = await stat(logPath).catch(() => undefined);
    currentSize = info?.size ?? 0;
  };

  const appendOne = async (buf: Buffer): Promise<void> => {
    await ensureInit();
    let payload = buf;
    if (payload.byteLength > maxFileBytes) {
      payload = payload.subarray(payload.byteLength - maxFileBytes);
    }
    if (currentSize > 0 && currentSize + payload.byteLength > maxFileBytes) {
      await rename(logPath, `${logPath}.1`).catch(() => undefined);
      currentSize = 0;
    }
    await appendFile(logPath, payload);
    currentSize += payload.byteLength;
  };

  return {
    write(chunk) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.byteLength === 0) return;
      if (pendingBytes + buf.byteLength > MAX_PENDING_LOG_BYTES) {
        if (!droppedNotice) {
          droppedNotice = true;
          const marker = Buffer.from(
            "\n[nexus-preview] 日志输出过快，已略过部分缓冲内容\n",
            "utf8",
          );
          pendingBytes += marker.byteLength;
          chain = chain
            .then(() => appendOne(marker))
            .catch(() => undefined)
            .finally(() => {
              pendingBytes = Math.max(0, pendingBytes - marker.byteLength);
            });
        }
        return;
      }
      droppedNotice = false;
      pendingBytes += buf.byteLength;
      chain = chain
        .then(() => appendOne(buf))
        .catch(() => undefined)
        .finally(() => {
          pendingBytes = Math.max(0, pendingBytes - buf.byteLength);
        });
    },
    flush() {
      return chain;
    },
  };
}

/** 替换日志文本中的平台配置根路径（原始、resolved、正斜杠、JSON 双反斜杠四种形态，PR-04）。 */
export function redactLogText(text: string, roots: readonly string[]): string {
  if (text === "" || roots.length === 0) return text;
  const variants = new Set<string>();
  for (const root of roots) {
    if (!root || root.trim() === "") continue;
    const candidates = [root, resolvePath(root)];
    for (const candidate of candidates) {
      const stripped = candidate.replace(/[\\/]+$/, "");
      if (stripped.length < 2) continue;
      variants.add(stripped);
      variants.add(stripped.split("\\").join("/"));
      variants.add(stripped.split("/").join("\\"));
      variants.add(JSON.stringify(stripped).slice(1, -1));
    }
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  let out = text;
  for (const needle of ordered) {
    if (out.includes(needle)) out = out.replaceAll(needle, "<redacted-path>");
  }
  return out;
}

async function readFileTail(filePath: string, size: number, limit: number): Promise<Buffer> {
  const length = Math.min(size, limit);
  if (length <= 0) return Buffer.alloc(0);
  const offset = size - length;
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const res = await handle.read(buf, filled, length - filled, offset + filled);
      if (res.bytesRead === 0) break;
      filled += res.bytesRead;
    }
    return filled === length ? buf : buf.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/** 截断字节起点恰好落在多字节 UTF-8 中间时，丢弃前导续字节（0x80..0xBF）免得开头出乱码。 */
function decodeTailUtf8(buf: Buffer, wasSliced: boolean): string {
  if (!wasSliced || buf.length === 0) return buf.toString("utf8");
  let start = 0;
  while (start < buf.length && start < 4 && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

/** 异步尾读工程旋转日志并脱敏（PR-04、PR-11）。文件不存在回空串不报错。 */
export async function readPreviewLog(
  logPath: string,
  tailBytes: number,
  redactRoots: readonly string[],
): Promise<PreviewLogTailView> {
  const currentStat = await stat(logPath).catch(() => undefined);
  if (currentStat === undefined) {
    return { text: "", totalBytes: 0, truncated: false, updatedAt: null };
  }
  const backupPath = `${logPath}.1`;
  const backupStat = await stat(backupPath).catch(() => undefined);
  const backupSize = backupStat?.size ?? 0;
  const totalBytes = backupSize + currentStat.size;
  const truncated = totalBytes > tailBytes;

  let raw: Buffer;
  if (currentStat.size >= tailBytes) {
    raw = await readFileTail(logPath, currentStat.size, tailBytes);
  } else {
    const fromCurrent = await readFileTail(logPath, currentStat.size, currentStat.size);
    const remaining = tailBytes - fromCurrent.byteLength;
    const fromBackup =
      backupSize > 0 && remaining > 0
        ? await readFileTail(backupPath, backupSize, remaining)
        : Buffer.alloc(0);
    raw = fromBackup.byteLength > 0 ? Buffer.concat([fromBackup, fromCurrent]) : fromCurrent;
  }

  const decoded = decodeTailUtf8(raw, truncated);
  return {
    text: redactLogText(decoded, redactRoots),
    totalBytes,
    truncated,
    updatedAt: currentStat.mtime.toISOString(),
  };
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

function killWindowsTree(pid: number, fallback: () => void): void {
  const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
    windowsHide: true,
    stdio: "ignore",
  });
  killer.once("error", () => {
    try {
      fallback();
    } catch {
      // 进程已退出。
    }
  });
  killer.once("exit", (code) => {
    if (code !== 0) {
      try {
        fallback();
      } catch {
        // 进程已退出。
      }
    }
  });
}

/** 默认跨平台预览进程拉起器（POSIX 进程组 + Windows taskkill /T /F；认 exit 不认 close）。 */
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
    // 退出认 exit 不认 close：孙进程握着管道时 close 可能永远不来（AGENTS.md 2026-12-03 教训）。
    const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>(
      (resolve) => {
        child.once("exit", (code, signal) => {
          settled = true;
          resolve({ code, signal: signal ?? null });
        });
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          resolve({ code: null, signal: null, error });
        });
      },
    );

    let stopping: Promise<void> | undefined;
    let inGracePhase = false;
    let graceDeadline = Number.POSITIVE_INFINITY;
    let nextForceWaitMs = FORCE_KILL_WAIT_MS;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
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
          if (inGracePhase && tightened < graceDeadline && wakeGrace !== undefined) {
            graceDeadline = tightened;
            if (graceTimer !== undefined) clearTimeout(graceTimer);
            graceTimer = setTimeout(wakeGrace, Math.max(0, tightened - Date.now()));
            graceTimer.unref();
          }
          return stopping;
        }
        nextForceWaitMs = forceKillWaitMs;
        stopping = (async () => {
          if (settled || child.pid === undefined || child.exitCode !== null) {
            await writer.flush();
            return;
          }
          const pid = child.pid;
          if (isWin) {
            killWindowsTree(pid, () => child.kill("SIGKILL"));
            const wait = waitUnref(Math.max(graceMs, nextForceWaitMs));
            await Promise.race([exited, wait.promise]);
            wait.cancel();
            await writer.flush();
            return;
          }
          killPosixGroup(pid, "SIGTERM", () => child.kill("SIGTERM"));
          inGracePhase = true;
          graceDeadline = Date.now() + Math.max(0, graceMs);
          const gracePromise = new Promise<void>((resolve) => {
            wakeGrace = resolve;
            graceTimer = setTimeout(resolve, Math.max(0, graceDeadline - Date.now()));
            graceTimer.unref();
          });
          await Promise.race([exited, gracePromise]);
          inGracePhase = false;
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          if (!settled) {
            killPosixGroup(pid, "SIGKILL", () => child.kill("SIGKILL"));
            const hard = waitUnref(nextForceWaitMs);
            await Promise.race([exited, hard.promise]);
            hard.cancel();
          }
          await writer.flush();
        })();
        return stopping;
      },
    };
  };
}
