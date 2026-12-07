import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isSafeFileName } from "./remote.ts";
import type { RegistryLogicalSnapshot } from "./repo.ts";

/**
 * 平台本机注册表与核心状态快照（规格 BK-09；设计 P3「平台本机快照」）。
 * 目录权限 0700，文件权限 0600，先写 .tmp 核验非空/可读/SHA-256 再原子 rename；
 * 外部 PostgreSQL 走异步 pg_dump（口令仅走环境变量不进命令行参数），PGlite 走逻辑快照导出。
 */

export const REGISTRY_DIR_NAME = "registry";
export const REGISTRY_DECLARED_PATH = "registry";

export class RegistryBackupError extends Error {
  readonly code: string;
  readonly humanReason: string;
  readonly stderr: string;

  constructor(code: string, humanReason: string, stderr = "", options?: { cause?: unknown }) {
    super(humanReason, options);
    this.name = "RegistryBackupError";
    this.code = code;
    this.humanReason = humanReason;
    this.stderr = stderr;
  }
}

export interface RegistrySnapshotRequest {
  tmpPath: string;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface RegistrySnapshotWriterResult {
  /** 文件扩展后缀，如 ".json" 或 ".dump"。 */
  extension: string;
  /** 是否校验 JSON 可解析性。 */
  verifyJson?: boolean;
}

export type RegistrySnapshotWriter = (
  req: RegistrySnapshotRequest,
) => Promise<RegistrySnapshotWriterResult | void>;

export interface RegistryBackupOutcome {
  fileName: string;
  sizeBytes: number;
  sha256: string;
}

export function registryBackupDirOf(backupRoot: string): string {
  return join(backupRoot, REGISTRY_DIR_NAME);
}

/** 确保本机注册表快照目录存在并设为 0700。 */
export async function ensureRegistryBackupDir(backupRoot: string): Promise<string> {
  const dir = registryBackupDirOf(backupRoot);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  return dir;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatRegistryFileName(at: Date, uniqueId: string, extension: string): string {
  const stamp =
    `${String(at.getUTCFullYear())}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCDate())}` +
    `-${pad2(at.getUTCHours())}${pad2(at.getUTCMinutes())}${pad2(at.getUTCSeconds())}`;
  const tag = uniqueId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "00000000";
  const ext =
    /^\.[A-Za-z0-9._-]{1,16}$/.test(extension) && !extension.includes("..") ? extension : "";
  return `${stamp}-${tag}-registry${ext}`;
}

/** 从连接串提取 libpq 环境变量：口令绝不进入命令行参数与日志。 */
export function pgEnvFromUrl(databaseUrl: string): Record<string, string> {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch (err) {
    throw new RegistryBackupError("invalid_db_url", "数据库连接配置不合法，无法导出快照", "", {
      cause: err,
    });
  }
  const env: Record<string, string> = {};
  if (parsed.hostname !== "") env.PGHOST = parsed.hostname;
  if (parsed.port !== "") env.PGPORT = parsed.port;
  if (parsed.username !== "") env.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password !== "") env.PGPASSWORD = decodeURIComponent(parsed.password);
  const dbName = parsed.pathname.replace(/^\/+/, "");
  if (dbName !== "") env.PGDATABASE = decodeURIComponent(dbName);
  const sslMode = parsed.searchParams.get("sslmode");
  if (sslMode !== null && sslMode !== "") env.PGSSLMODE = sslMode;
  return env;
}

/** 外部 PostgreSQL 模式：异步 spawn pg_dump，不经 shell、不泄露口令、支持中止与超时。 */
export function createPgDumpWriter(
  databaseUrl: string,
  command = "pg_dump",
): RegistrySnapshotWriter {
  return async ({ tmpPath, signal, timeoutMs }) => {
    const pgEnv = pgEnvFromUrl(databaseUrl);
    const childEnv: NodeJS.ProcessEnv = {
      ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
      ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      ...pgEnv,
    };

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new RegistryBackupError("aborted", "平台正在关停，本机快照已中止"));
        return;
      }
      const child = spawn(command, ["--format=custom", "--file", tmpPath], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      const MAX_STDERR = 64 * 1024;
      child.stdout?.resume();
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes < MAX_STDERR) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        }
      });

      let settled = false;
      let timedOut = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (err === undefined) resolve();
        else reject(err);
      };
      const onAbort = (): void => {
        child.kill("SIGTERM");
        finish(new RegistryBackupError("aborted", "平台正在关停，本机快照已中止"));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        finish(new RegistryBackupError("timed_out", "数据库快照导出超时"));
      }, timeoutMs);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          finish(
            new RegistryBackupError(
              "pg_dump_missing",
              "平台未找到 pg_dump 工具，无法完成数据库快照",
              err.message,
              { cause: err },
            ),
          );
          return;
        }
        finish(
          new RegistryBackupError("pg_dump_error", "数据库快照工具启动失败", err.message, {
            cause: err,
          }),
        );
      });
      child.on("close", (code) => {
        if (timedOut || signal.aborted) return;
        if (code === 0) {
          finish();
          return;
        }
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        finish(new RegistryBackupError("pg_dump_failed", "平台数据库快照导出失败", stderr));
      });
    });

    return { extension: ".dump", verifyJson: false };
  };
}

/** 进程内 PGlite 模式：逻辑导出公开表快照并写入 .tmp（0600）。 */
export function createLogicalSnapshotWriter(
  exportFn: () => Promise<RegistryLogicalSnapshot>,
): RegistrySnapshotWriter {
  return async ({ tmpPath, signal }) => {
    if (signal.aborted) {
      throw new RegistryBackupError("aborted", "平台正在关停，本机快照已中止");
    }
    const snapshot = await exportFn();
    const content = `${JSON.stringify(snapshot)}\n`;
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    return { extension: ".json", verifyJson: true };
  };
}

/** 执行一次本机注册表快照：写 .tmp → 校验非空可读与 SHA-256 → 0600 原子落盘。 */
export async function runRegistryBackup(options: {
  backupRoot: string;
  at: Date;
  uniqueId: string;
  writer: RegistrySnapshotWriter;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<RegistryBackupOutcome> {
  const dir = await ensureRegistryBackupDir(options.backupRoot);
  const tag = options.uniqueId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "tmp";
  const tmpPath = join(dir, `.tmp-${tag}`);
  let renamed = false;
  try {
    const meta = (await options.writer({
      tmpPath,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })) ?? { extension: ".json", verifyJson: false };

    const info = await stat(tmpPath);
    if (!info.isFile() || info.size <= 0) {
      throw new RegistryBackupError("empty_snapshot", "本机快照文件为空，已放弃落盘");
    }
    const bytes = await readFile(tmpPath);
    if (bytes.length <= 0) {
      throw new RegistryBackupError("empty_snapshot", "本机快照文件为空，已放弃落盘");
    }
    if (meta.verifyJson === true) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString("utf8")) as unknown;
      } catch (err) {
        throw new RegistryBackupError("corrupt_snapshot", "本机快照校验损坏，已放弃落盘", "", {
          cause: err,
        });
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new RegistryBackupError("corrupt_snapshot", "本机快照校验损坏，已放弃落盘");
      }
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const fileName = formatRegistryFileName(options.at, options.uniqueId, meta.extension);
    if (!isSafeFileName(fileName)) {
      throw new RegistryBackupError("invalid_name", "本机快照文件名不合法");
    }
    const finalPath = join(dir, fileName);
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, finalPath);
    renamed = true;
    await chmod(finalPath, 0o600);
    return { fileName, sizeBytes: bytes.length, sha256 };
  } finally {
    if (!renamed) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

/** 仅在新一份注册表快照落库之后修剪超出保留代数的本机旧文件（规格 BK-09）。 */
export async function pruneRegistryFiles(
  backupRoot: string,
  fileNames: readonly string[],
): Promise<string[]> {
  const dir = registryBackupDirOf(backupRoot);
  const removed: string[] = [];
  for (const name of fileNames) {
    if (!isSafeFileName(name)) continue;
    await rm(join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}
