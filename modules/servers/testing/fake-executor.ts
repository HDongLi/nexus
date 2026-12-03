import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ExecutorError,
  type CommandResult,
  type Connection,
  type Executor,
  type ExecutorFailure,
} from "../executor.ts";
import { downloadCommand } from "../ssh-download.ts";
import { uploadCommand } from "../ssh-executor.ts";

/**
 * 假执行器（设计 06a「假执行器」，2026-11-30）：集成测试和端到端用，从出口出门
 * （组合根在端到端里要拿得到它，而应用层不许伸进模块的内部文件）。
 *
 * 记下收到的每一条命令；结局先看 script（一张「匹配加结局」的表，自上往下第一条对上的算数），
 * 没命中走主机名约定——端到端靠它演「通」和「连不上」，登记时填什么主机名就演哪一种，不用另开接口：
 *   unreachable. 开头  连不上        badkey. 开头  认不过钥匙
 *   nohost. 开头      解析不出      hang. 开头    挂起，直到 timeoutMs 到（用注入的 timers 计时）
 * 其余一律通，标准输出回一行固定的记号。标准错误是仿 OpenSSH 的英文固定串（分类靠认它们）。
 * 失败一律拒绝成 ExecutorError，和真实实现同一个契约。
 */

export interface FakeCall {
  host: string;
  command: string[];
  at: Date;
}

/** 传过去的一个文件（设计 06b「执行器往下加的三样」第 1 样，2026-11-30）：主机、平台这边的路径、远端的路径、时刻。 */
export interface FakeUpload {
  host: string;
  localPath: string;
  remotePath: string;
  at: Date;
}

/** 取回来的一个文件（设计 09「模块边界」的 download，2026-12-03）：主机、远端的路径、平台这边的路径、时刻。 */
export interface FakeDownload {
  host: string;
  remotePath: string;
  localPath: string;
  at: Date;
}

/** 一条脚本可以编排的结局。`fail` 是远端命令自己失败（退出码 1），标准错误的原文可编排。 */
export type FakeOutcome =
  | "ok"
  | "auth_rejected"
  | "host_unknown"
  | "host_key_mismatch"
  | "unreachable"
  | "timeout"
  | "hang"
  | { kind: "fail"; stderr: string };

export interface FakeScriptEntry {
  host?: string;
  commandIncludes?: string;
  outcome: FakeOutcome;
}

export interface FakeExecutor {
  executor: Executor;
  /** 收到的每一条：主机、命令、时刻（取注入的时钟）。只数 run；传的文件记在 uploads。 */
  calls: FakeCall[];
  /** 传过去的每个文件（2026-11-30 第二波加）。 */
  uploads: FakeUpload[];
  /** 取回来的每个文件（2026-12-03 T-0089 加）。 */
  downloads: FakeDownload[];
  /** 一张表：自上往下，第一条对上的算数。测试往里推。run 和 upload 都认。 */
  script: FakeScriptEntry[];
}

/** 通的时候标准输出回的那一行记号。 */
export const FAKE_STDOUT = "nexus-fake-executor: ok\n";

/** 仿 OpenSSH 的几句标准错误。 */
export const FAKE_STDERR = {
  unreachable: (target: Connection): string =>
    `ssh: connect to host ${target.host} port ${String(target.port)}: Connection refused`,
  authRejected: (target: Connection): string =>
    `${target.user}@${target.host}: Permission denied (publickey).`,
  hostUnknown: (target: Connection): string =>
    `ssh: Could not resolve hostname ${target.host}: Name or service not known`,
  hostKeyMismatch: "Host key verification failed.",
  fail: "fake executor: the command failed",
} as const;

/** ssh 自己出错的退出码；远端命令自己失败是 1。 */
const EXIT = { remote: 1, ssh: 255 } as const;

function outcomeByHost(host: string): FakeOutcome {
  if (host.startsWith("unreachable.")) return "unreachable";
  if (host.startsWith("badkey.")) return "auth_rejected";
  if (host.startsWith("nohost.")) return "host_unknown";
  if (host.startsWith("hang.")) return "hang";
  return "ok";
}

function pick(
  script: readonly FakeScriptEntry[],
  target: Connection,
  command: readonly string[],
): FakeOutcome {
  const entry = script.find(
    (item) =>
      (item.host === undefined || item.host === target.host) &&
      (item.commandIncludes === undefined || command.join(" ").includes(item.commandIncludes)),
  );
  return entry?.outcome ?? outcomeByHost(target.host);
}

const failure = (
  kind: ExecutorFailure,
  stderr: string,
  exitCode: number | null,
  command: readonly string[],
): ExecutorError => new ExecutorError({ kind, stderr, exitCode, command });

/** 一种结局对应的拒绝（ok、timeout、hang 不在此列）。 */
function fakeFailure(
  outcome: Exclude<FakeOutcome, "ok" | "timeout" | "hang">,
  target: Connection,
  command: readonly string[],
): ExecutorError {
  if (typeof outcome === "object")
    return failure("remote_failed", outcome.stderr, EXIT.remote, command);
  switch (outcome) {
    case "auth_rejected":
      return failure("auth_rejected", FAKE_STDERR.authRejected(target), EXIT.ssh, command);
    case "host_unknown":
      return failure("host_unknown", FAKE_STDERR.hostUnknown(target), EXIT.ssh, command);
    case "host_key_mismatch":
      return failure("host_key_mismatch", FAKE_STDERR.hostKeyMismatch, EXIT.ssh, command);
    default:
      return failure("unreachable", FAKE_STDERR.unreachable(target), EXIT.ssh, command);
  }
}

/** 挂起：直到 timeoutMs 到按超时拒绝；中途被中止就按中止拒绝。用注入的 timers 计时，测试拨表就收。 */
function hangUntilTimeout(
  timers: Timers,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  command: readonly string[],
): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    let handle: TimerHandle | undefined;
    const onAbort = (): void => {
      if (handle !== undefined) timers.clear(handle);
      reject(failure("aborted", "", null, command));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    handle = timers.set(() => {
      signal?.removeEventListener("abort", onAbort);
      reject(failure("timed_out", "", null, command));
    }, timeoutMs);
  });
}

export interface FakeExecutorOptions {
  now?: () => Date;
  timers?: Timers;
  /**
   * 取回时落真目录用的：远端路径换成平台这边的一个真文件，成的 download 把它拷到 localPath（父目录由这里建）。
   * 不给、或者回 undefined，成一个空文件——假的 download 总在 localPath 留下点什么，和真件「成了就有文件」对得上。
   */
  downloadSource?: (remotePath: string) => string | undefined;
}

export function createFakeExecutor(options: FakeExecutorOptions = {}): FakeExecutor {
  const calls: FakeCall[] = [];
  const uploads: FakeUpload[] = [];
  const downloads: FakeDownload[] = [];
  const script: FakeScriptEntry[] = [];
  const now = options.now ?? ((): Date => new Date());
  const timers = options.timers ?? createRealTimers();

  return {
    calls,
    uploads,
    downloads,
    script,
    executor: {
      // 假执行器恒真：它不需要部署钥匙。
      configured: true,
      run(target, command, runOptions): Promise<CommandResult> {
        calls.push({ host: target.host, command: [...command], at: now() });
        if (runOptions.signal?.aborted) {
          return Promise.reject(failure("aborted", "", null, command));
        }
        const outcome = pick(script, target, command);
        if (outcome === "ok") {
          return Promise.resolve({ stdout: FAKE_STDOUT, stderr: "", exitCode: 0 });
        }
        if (outcome === "timeout") {
          return Promise.reject(failure("timed_out", "", null, command));
        }
        if (outcome === "hang") {
          return hangUntilTimeout(timers, runOptions.signal, runOptions.timeoutMs, command);
        }
        return Promise.reject(fakeFailure(outcome, target, command));
      },
      // 2026-11-30 第二波加（设计 06b，只增）：结局和 run 同一张表——连不上、认不过钥匙、远端写不进，
      // 和一条命令跑不成是同一族结局（规格 RL-40 的「传不过去」）。run 的函数体一字没动。
      upload(target, localPath, remotePath, runOptions): Promise<void> {
        // 按真实实现在远端跑的那条命令认脚本：测试拿它的特征（nexus-upload）编排「传不过去」。
        const command = uploadCommand(remotePath);
        uploads.push({ host: target.host, localPath, remotePath, at: now() });
        if (runOptions.signal?.aborted) {
          return Promise.reject(failure("aborted", "", null, command));
        }
        const outcome = pick(script, target, command);
        if (outcome === "ok") return Promise.resolve();
        if (outcome === "timeout") {
          return Promise.reject(failure("timed_out", "", null, command));
        }
        if (outcome === "hang") {
          return hangUntilTimeout(timers, runOptions.signal, runOptions.timeoutMs, command);
        }
        return Promise.reject(fakeFailure(outcome, target, command));
      },
      // 2026-12-03 T-0089 加（设计 09，只增）：结局和 run 同一张表；成了就在 localPath 落一个真文件。
      async download(target, remotePath, localPath, runOptions): Promise<void> {
        // 按真实实现在远端跑的那条命令认脚本：测试拿它的特征（nexus-download）编排「取不回来」。
        const command = downloadCommand(remotePath);
        downloads.push({ host: target.host, remotePath, localPath, at: now() });
        if (runOptions.signal?.aborted) {
          throw failure("aborted", "", null, command);
        }
        const outcome = pick(script, target, command);
        if (outcome === "timeout") {
          throw failure("timed_out", "", null, command);
        }
        if (outcome === "hang") {
          return hangUntilTimeout(timers, runOptions.signal, runOptions.timeoutMs, command);
        }
        if (outcome !== "ok") throw fakeFailure(outcome, target, command);
        try {
          await mkdir(dirname(localPath), { recursive: true });
          const source = options.downloadSource?.(remotePath);
          if (source === undefined) await writeFile(localPath, "");
          else await copyFile(source, localPath);
        } catch (err) {
          // 本地落不了文件：和真件一样按平台自己的问题报，不冒充远端失败。
          throw new ExecutorError({
            kind: "unavailable",
            exitCode: null,
            stderr: "",
            command,
            detail: `写不了要落的文件：${(err as Error).message}`,
            cause: err,
          });
        }
      },
    },
  };
}
