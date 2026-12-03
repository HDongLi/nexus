import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import {
  classifyFailure,
  ExecutorError,
  type Connection,
  type Executor,
  type RunOptions,
} from "./executor.ts";

/**
 * 执行器的第三样：把服务器上的一个文件取回平台（设计 09「模块边界」的 download，2026-12-03 T-0089 只增）。
 * 导出的成品从交接目录回到平台的暂存：真实实现是同一条连接上的 `cat`，标准输出经管道落进本地文件。
 *
 * 不走 ssh-executor.ts 的那个 ssh()：它用 execFile，把标准输出整份收进内存（上限 64 MiB）；二进制文件走它既吃内存
 * 又会超限。这里直接起子进程、把标准输出接进写流，多大的成品都只占一小段管道（upload 的镜像）。
 * 结局同一张分类表：超时、被中止、连不上那一族都和 run 一样认；ssh 自己的参数一字不差（buildSshArgs）。
 * 失败时把可能已经落下的半个本地文件删掉——调用方只认「成」，落下的半个文件不许冒充成品。
 * 远端父目录由调用方先用 run 建好，本地文件的父目录也由调用方先建好（和 upload 的约定对称）。
 */

/**
 * 取文件在远端跑的那条命令：`sh -c 'cat -- "$1"' nexus-download <远端路径>`。
 * 远端路径是 `$1`，由执行器按远端 shell 的规则加引号后才拼上去，带空格也不散。文件不在时 cat 退出非零，
 * 按 remote_failed 落定。纯函数（假执行器也拿它认脚本）。
 */
export function downloadCommand(remotePath: string): string[] {
  return ["sh", "-c", 'cat -- "$1"', "nexus-download", remotePath];
}

export interface DownloaderOptions {
  /** 不给就是没配钥匙：download 一律拒绝成 unavailable（同 run）。 */
  keyFile: string | undefined;
  executable: string;
  preArgs: readonly string[];
  /** 标准错误的留量（同 run 的 maxBuffer：只留这么多，超了也不算失败）。 */
  maxBuffer: number;
  /** 一条 ssh 命令的参数（不含开头的 ssh）：由 ssh-executor.ts 给，和 run、upload 同一个拼法。 */
  buildArgs(target: Connection, command: readonly string[]): string[];
  /** 超时收掉子进程之后调一次，带上它的进程号（测试验「超时后子进程已结束」）。 */
  onTimeout?: ((info: { pid: number | undefined }) => void) | undefined;
}

export function createDownloader(options: DownloaderOptions): Executor["download"] {
  const { keyFile, executable, preArgs, maxBuffer, buildArgs } = options;

  return (target: Connection, remotePath: string, localPath: string, runOptions: RunOptions) => {
    const command = downloadCommand(remotePath);
    if (keyFile === undefined) {
      return Promise.reject(
        new ExecutorError({
          kind: "unavailable",
          exitCode: null,
          stderr: "",
          command,
          detail: "平台没有配部署钥匙（DEPLOY_KEY_FILE）",
        }),
      );
    }
    // 来的时候已经中止了：不起进程。
    if (runOptions.signal?.aborted === true) {
      return Promise.reject(
        new ExecutorError({ kind: "aborted", exitCode: null, stderr: "", command }),
      );
    }
    const args = buildArgs(target, command);
    return new Promise<void>((resolve, reject) => {
      /** 平台这边写不了本地文件时记下的原因；子进程收掉之后按它报，不冒充超时。 */
      let localFailure: Error | undefined;
      /** 这只定时器到过点：结局是超时，不是被中止（被中止看信号）。 */
      let expired = false;
      let spawnError: Error | undefined;
      let exitCode: number | null = null;
      let finished = false;
      const stderrParts: Buffer[] = [];
      let stderrBytes = 0;
      let childClosed = false;
      let outClosed = false;

      const settle = (): void => {
        // 两头都收了才算完：成件要等本地文件写完（管道里的字节还在路上），失败要等进程的退出码。
        if (childClosed && outClosed) finish();
      };

      const failure = (): ExecutorError => {
        const stderr = Buffer.concat(stderrParts).toString("utf8");
        if (localFailure !== undefined) {
          return new ExecutorError({
            kind: "unavailable",
            exitCode: null,
            stderr,
            command,
            detail: `写不了要落的文件：${localFailure.message}`,
            cause: localFailure,
          });
        }
        if (spawnError !== undefined) {
          return new ExecutorError({
            kind: "unavailable",
            exitCode: null,
            stderr,
            command,
            detail: `起不了可执行文件 ${executable}：${spawnError.message}`,
            cause: spawnError,
          });
        }
        // 被平台自己收掉的（超时、中止）退出码是 null：先认这两样，再按退出码分类——
        // 不然被超时收掉的子进程会被当成「起不了进程」（2026-12-03 集成测试实弹，Windows 上被杀的进程没有退出码）。
        if (runOptions.signal?.aborted === true) {
          return new ExecutorError({ kind: "aborted", exitCode, stderr, command });
        }
        // 有退出码却分类成 ok 只可能是内部对不上：按远端没跑成处理，不把 ok 当失败 kind 往下传（同 ssh-executor）。
        const classified = classifyFailure(exitCode, stderr, expired);
        return new ExecutorError({
          kind: classified === "ok" ? "remote_failed" : classified,
          exitCode,
          stderr,
          command,
        });
      };

      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        runOptions.signal?.removeEventListener("abort", onAbort);
        if (exitCode === 0 && localFailure === undefined && spawnError === undefined) {
          resolve();
          return;
        }
        // 失败：把可能已经落下的半个文件删掉，再把结局交出去。删不掉不算新的失败。
        void unlink(localPath)
          .catch(() => undefined)
          .then(() => reject(failure()));
      };

      const child = spawn(executable, [...preArgs, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        killSignal: "SIGKILL",
        windowsHide: true,
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes <= maxBuffer) stderrParts.push(chunk);
      });
      const out = createWriteStream(localPath);
      out.on("error", (err: Error) => {
        // 本地文件写不进（盘满、目录不在）：收掉 ssh（它还在往管道里写），结局按平台自己的问题报。
        localFailure = err;
        child.kill("SIGKILL");
      });
      out.on("close", () => {
        outClosed = true;
        settle();
      });
      const onAbort = (): void => {
        child.kill("SIGKILL");
      };
      runOptions.signal?.addEventListener("abort", onAbort, { once: true });
      // 超时自己计时、自己收：超时和被中止要分得开——被中止看信号，超时看这只定时器到没到点。
      const deadline = setTimeout(() => {
        expired = true;
        options.onTimeout?.({ pid: child.pid });
        child.kill("SIGKILL");
      }, runOptions.timeoutMs);
      child.on("error", (err: Error) => {
        // 起不了进程（找不到可执行文件）：有的平台之后不再有 close 事件，这里就当它收了。
        spawnError = err;
        childClosed = true;
        settle();
      });
      child.stdout?.pipe(out);
      child.on("close", (code) => {
        exitCode = code;
        childClosed = true;
        // 进程收了、写流还开着（管道里的字节还在路上，或者 ssh 根本没起就断了）：把它收掉，写流自己的 close 再 settle。
        if (!outClosed && !out.destroyed && !out.writableEnded) out.end();
        else if (!outClosed && out.destroyed) outClosed = true;
        settle();
      });
    });
  };
}
