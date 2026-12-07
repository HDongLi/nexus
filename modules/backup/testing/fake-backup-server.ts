import {
  downloadCommand,
  ExecutorError,
  FAKE_STDERR,
  type CommandResult,
  type Connection,
  type Executor,
  type ExecutorFailure,
} from "@nexus/servers";
import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { scriptOf } from "../remote.ts";

/**
 * 假备份服务器（设计 P3「testing/fake-backup-server.ts」）：
 * 套在服务器模块假执行器外面的一层假件，按脚本常量认出 BACKUP_PATH_SCRIPT 与 PRUNE_FILES_SCRIPT，
 * 认不出的原样交给 base。按编排表演成功/缺失/权限不足/失败/超时/挂起，并在内存中记录远端 backups/ 目录下的文件，
 * 供单测、集成测试与端到端复用。
 */

export type FakeBackupOutcomeKind =
  | "ok"
  | "missing"
  | "permission"
  | "kind_mismatch"
  | "fail"
  | "timeout"
  | "hang"
  | "unreachable"
  | "auth_rejected"
  | "host_unknown"
  | "host_key_mismatch";

export interface FakeBackupEntry {
  host?: string;
  script?: "backup" | "prune";
  declaredPath?: string;
  outcome: FakeBackupOutcomeKind;
  sizeBytes?: number;
  stdout?: string;
  stderr?: string;
  times?: number;
}

export interface FakeBackupCall {
  host: string;
  script: "backup" | "prune";
  args: string[];
  at: Date;
}

export interface FakeBackupWorldFile {
  script?: FakeBackupEntry[];
}

export interface FakeBackupOptions {
  base: Executor;
  now?: () => Date;
  timers?: Timers;
  worldFile?: string;
  script?: FakeBackupEntry[];
}

export interface FakeBackupServer {
  executor: Executor;
  calls: FakeBackupCall[];
  script: FakeBackupEntry[];
  /** 查询某主机某备份目录下当前留存的假文件名清单（验证修剪与失败保底）。 */
  filesOn(host: string, backupDir: string): string[];
  /** 放行挂起中的命令，返回放行条数。 */
  releaseHanging(): number;
}

const failure = (
  kind: ExecutorFailure,
  stderr: string,
  exitCode: number | null,
  command: readonly string[],
): ExecutorError => new ExecutorError({ kind, stderr, exitCode, command });

function rejected(
  kind: "unreachable" | "auth_rejected" | "host_unknown" | "host_key_mismatch",
  target: Connection,
  command: readonly string[],
): ExecutorError {
  switch (kind) {
    case "auth_rejected":
      return failure("auth_rejected", FAKE_STDERR.authRejected(target), 255, command);
    case "host_unknown":
      return failure("host_unknown", FAKE_STDERR.hostUnknown(target), 255, command);
    case "host_key_mismatch":
      return failure("host_key_mismatch", FAKE_STDERR.hostKeyMismatch, 255, command);
    default:
      return failure("unreachable", FAKE_STDERR.unreachable(target), 255, command);
  }
}

const CHUNK_SIZE = 65_536;

/** 按确定性种子生成 64 KiB 底纹，供 sha256 计算与 download() 异步写出保持字节完全一致（2026-12-07 W5-P6-BE）。 */
function buildPattern(seed: string): Buffer {
  const digest = createHash("sha256").update(seed).digest();
  const pattern = Buffer.allocUnsafe(CHUNK_SIZE);
  for (let offset = 0; offset < CHUNK_SIZE; offset += digest.length) {
    digest.copy(pattern, offset, 0, Math.min(digest.length, CHUNK_SIZE - offset));
  }
  return pattern;
}

function deterministicSha256(seed: string, sizeBytes: number): string {
  const hash = createHash("sha256");
  const pattern = buildPattern(seed);
  const chunk = Buffer.from(pattern);
  let remaining = sizeBytes;
  let index = 0;
  while (remaining > 0) {
    const len = Math.min(CHUNK_SIZE, remaining);
    if (len >= 4) {
      chunk.writeUInt32BE(index >>> 0, 0);
      hash.update(chunk.subarray(0, len));
    } else {
      hash.update(pattern.subarray(0, len));
    }
    remaining -= len;
    index += 1;
  }
  return hash.digest("hex");
}

async function writeDeterministicFile(
  localPath: string,
  seed: string,
  sizeBytes: number,
  signal: AbortSignal | undefined,
  command: readonly string[],
): Promise<void> {
  const handle = await open(localPath, "w");
  try {
    const pattern = buildPattern(seed);
    const chunk = Buffer.from(pattern);
    let remaining = sizeBytes;
    let index = 0;
    while (remaining > 0) {
      if (signal?.aborted === true) throw failure("aborted", "", null, command);
      const len = Math.min(CHUNK_SIZE, remaining);
      if (len >= 4) {
        chunk.writeUInt32BE(index >>> 0, 0);
        await handle.write(chunk, 0, len);
      } else {
        await handle.write(pattern, 0, len);
      }
      remaining -= len;
      index += 1;
    }
  } finally {
    await handle.close();
  }
}

export function createFakeBackupServer(options: FakeBackupOptions): FakeBackupServer {
  const { base } = options;
  const now = options.now ?? ((): Date => new Date());
  const timers = options.timers ?? createRealTimers();
  const script: FakeBackupEntry[] = [...(options.script ?? [])];
  const calls: FakeBackupCall[] = [];
  const used = new Map<unknown, number>();
  const holding = new Set<() => void>();
  const stored = new Map<string, Set<string>>();
  const storedFiles = new Map<string, { seed: string; sizeBytes: number }>();

  const dirKey = (host: string, backupDir: string): string => `${host}\0${backupDir}`;
  const fileKey = (host: string, remotePath: string): string =>
    `${host}\0${remotePath.replace(/\/+/g, "/")}`;
  const bucketOf = (host: string, backupDir: string): Set<string> => {
    const key = dirKey(host, backupDir);
    let set = stored.get(key);
    if (set === undefined) {
      set = new Set();
      stored.set(key, set);
    }
    return set;
  };

  const hold = (signal: AbortSignal | undefined, command: readonly string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      const onAbort = (): void => {
        holding.delete(open);
        reject(failure("aborted", "", null, command));
      };
      const open = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      holding.add(open);
    });

  async function fromFile(): Promise<FakeBackupWorldFile> {
    if (options.worldFile === undefined) return {};
    try {
      return JSON.parse(await readFile(options.worldFile, "utf8")) as FakeBackupWorldFile;
    } catch {
      return {};
    }
  }

  function pick(
    target: Connection,
    name: "backup" | "prune",
    declaredPath: string | undefined,
    fileEntries: FakeBackupEntry[],
  ): FakeBackupEntry | undefined {
    const candidates = [
      ...fileEntries.map((entry) => ({ entry, key: `file:${JSON.stringify(entry)}` as unknown })),
      ...script.map((entry) => ({ entry, key: entry as unknown })),
    ];
    const hit = candidates.find(({ entry, key }) => {
      if (entry.script !== undefined && entry.script !== name) return false;
      if (entry.host !== undefined && entry.host !== target.host) return false;
      if (entry.declaredPath !== undefined && entry.declaredPath !== declaredPath) return false;
      if (entry.times !== undefined && (used.get(key) ?? 0) >= entry.times) return false;
      used.set(key, (used.get(key) ?? 0) + 1);
      return true;
    });
    return hit?.entry;
  }

  return {
    calls,
    script,
    filesOn(host, backupDir) {
      return [...(stored.get(dirKey(host, backupDir)) ?? [])].sort();
    },
    releaseHanging() {
      const released = [...holding];
      holding.clear();
      for (const open of released) open();
      return released.length;
    },
    executor: {
      get configured() {
        return base.configured;
      },
      async run(target, command, runOptions): Promise<CommandResult> {
        const name = scriptOf(command);
        if (name === undefined) return base.run(target, command, runOptions);
        const args = command.slice(4);
        const declaredPath = name === "backup" ? args[3] : undefined;
        calls.push({ host: target.host, script: name, args: [...args], at: now() });
        if (runOptions.signal?.aborted) throw failure("aborted", "", null, command);

        const file = await fromFile();
        const entry = pick(target, name, declaredPath, file.script ?? []);
        const outcome = entry?.outcome ?? "ok";

        if (
          outcome === "unreachable" ||
          outcome === "auth_rejected" ||
          outcome === "host_unknown" ||
          outcome === "host_key_mismatch"
        ) {
          throw rejected(outcome, target, command);
        }
        if (outcome === "timeout") {
          return new Promise<never>((_resolve, reject) => {
            let handle: TimerHandle | undefined;
            const onAbort = (): void => {
              if (handle !== undefined) timers.clear(handle);
              reject(failure("aborted", "", null, command));
            };
            runOptions.signal?.addEventListener("abort", onAbort, { once: true });
            handle = timers.set(() => {
              runOptions.signal?.removeEventListener("abort", onAbort);
              reject(failure("timed_out", "", null, command));
            }, runOptions.timeoutMs);
          });
        }
        if (outcome === "hang") await hold(runOptions.signal, command);
        if (outcome === "fail") {
          throw failure("remote_failed", entry?.stderr ?? FAKE_STDERR.fail, 1, command);
        }
        if (entry?.stdout !== undefined) {
          return { stdout: entry.stdout, stderr: entry.stderr ?? "", exitCode: 0 };
        }
        if (name === "prune") {
          const backupDir = args[0] ?? "";
          const files = args.slice(1);
          const bucket = bucketOf(target.host, backupDir);
          const normalizedDir = backupDir.replace(/\/+$/, "");
          for (const fileName of files) {
            bucket.delete(fileName);
            storedFiles.delete(fileKey(target.host, `${normalizedDir}/${fileName}`));
          }
          return { stdout: `OK\t${String(files.length)}\n`, stderr: "", exitCode: 0 };
        }

        if (outcome === "missing") return { stdout: "SKIP\tmissing\n", stderr: "", exitCode: 0 };
        if (outcome === "permission")
          return { stdout: "FAIL\tpermission\n", stderr: "", exitCode: 0 };
        if (outcome === "kind_mismatch") {
          return { stdout: "FAIL\tkind_mismatch\n", stderr: "", exitCode: 0 };
        }

        const backupDir = args[1] ?? "";
        const targetKind = args[2] ?? "file";
        const outName = args[4] ?? "backup.bin";
        const sizeBytes = entry?.sizeBytes ?? (targetKind === "dir" ? 8192 : 4096);
        const seed = `${target.host}:${backupDir}:${outName}:${String(sizeBytes)}`;
        const sha256 = deterministicSha256(seed, sizeBytes);
        bucketOf(target.host, backupDir).add(outName);
        storedFiles.set(fileKey(target.host, `${backupDir.replace(/\/+$/, "")}/${outName}`), {
          seed,
          sizeBytes,
        });
        return {
          stdout: `OK\t${String(sizeBytes)}\t${sha256}\n`,
          stderr: "",
          exitCode: 0,
        };
      },
      upload: (target, localPath, remotePath, runOptions) =>
        base.upload(target, localPath, remotePath, runOptions),
      async download(target, remotePath, localPath, runOptions) {
        await base.download(target, remotePath, localPath, runOptions);
        const hit = storedFiles.get(fileKey(target.host, remotePath));
        if (hit === undefined) return;
        const command = downloadCommand(remotePath);
        if (runOptions.signal?.aborted) throw failure("aborted", "", null, command);
        await writeDeterministicFile(
          localPath,
          hit.seed,
          hit.sizeBytes,
          runOptions.signal,
          command,
        );
      },
    },
  };
}
