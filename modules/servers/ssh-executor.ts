import { execFile } from "node:child_process";
import {
  classifyFailure,
  ExecutorError,
  joinRemoteCommand,
  type CommandResult,
  type Connection,
  type Executor,
  type ExecutorFailure,
  type RunOptions,
} from "./executor.ts";

/**
 * 真实实现（设计 06a「真实实现」，2026-11-30）：起系统的 ssh 可执行文件，不引 Node 的 SSH 库。
 * 运维知识都在系统工具里，持续集成和开发机上不用多一个原生依赖；第二波的传文件也用系统工具。
 * 由 apps/api/src/compose.ts 从出口取（同 createGitRunner 的先例），用例文件不 import 它。
 *
 * 不读平台所在机器的 ssh 配置（`-F none`，裁决第 2 题）：行为只取决于库里的连接档案和一项配置，
 * 排障时不用猜平台所在机器上某个用户的配置文件。每条命令是一回 execFile，参数全部由平台显式给（buildSshArgs）。
 * 开发机上没有 ssh 也没关系：这个文件的集成测试把可执行文件换成 node（git 执行器验「一直挂起」的同款办法）。
 */

export interface SshExecutorOptions {
  /**
   * 部署钥匙文件的位置（配置项 DEPLOY_KEY_FILE）。不给就是这个执行器没配好：configured 是假，
   * run 一律拒绝成 unavailable。平台从头到尾不读这个文件的内容，只把它交给 ssh 的 -i（规格 RL-14）。
   */
  keyFile?: string | undefined;
  /** 平台自己的 known_hosts（<DATA_DIR>/ssh/known_hosts），不读、不写运行平台那个用户的。 */
  knownHostsFile: string;
  /** ssh 可执行文件，缺省 ssh。测试换成 node。 */
  executable?: string;
  /** 排在每条命令前面的参数。测试用：`["-e", "<脚本>", "--"]`。 */
  preArgs?: readonly string[];
  /** 每结束一个超时的子进程调一次，带上它的进程号。测试用它验「超时后子进程已结束」。 */
  onTimeout?: (info: { pid: number | undefined }) => void;
}

/**
 * 一条 ssh 命令的参数（不含开头的 ssh），每一样都有来历（设计 06a 的参数表）：
 * -F none 不读任何配置文件；-i 和 IdentitiesOnly=yes 只用这一把钥匙；BatchMode=yes 不许停下来问口令；
 * accept-new 加平台自己的 known_hosts：第一次连把主机密钥记下，之后变了就拒绝（裁决第 1 题）；
 * `--` 之后才给主机名——规则层限定主机名首字符是字母、数字或方括号，以短横开头的值进不了选项位。
 * 纯函数：测试拿它对「起出来的命令行逐个参数」。
 */
export function buildSshArgs(
  options: { keyFile: string; knownHostsFile: string },
  target: Connection,
  command: readonly string[],
): string[] {
  return [
    "-F",
    "none",
    "-i",
    options.keyFile,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${options.knownHostsFile}`,
    "-p",
    String(target.port),
    "-l",
    target.user,
    "--",
    target.host,
    joinRemoteCommand(command),
  ];
}

export function createSshExecutor(options: SshExecutorOptions): Executor {
  const keyFile = options.keyFile;
  const executable = options.executable ?? "ssh";
  const preArgs = options.preArgs ?? [];

  return {
    get configured() {
      return keyFile !== undefined;
    },
    async run(target, command, runOptions: RunOptions): Promise<CommandResult> {
      if (keyFile === undefined) {
        throw new ExecutorError({
          kind: "unavailable",
          exitCode: null,
          stderr: "",
          command,
          detail: "平台没有配部署钥匙（DEPLOY_KEY_FILE）",
        });
      }
      const args = buildSshArgs(
        { keyFile, knownHostsFile: options.knownHostsFile },
        target,
        command,
      );
      // 来的时候已经中止了：不起进程。
      if (runOptions.signal?.aborted === true) {
        return Promise.reject(
          new ExecutorError({ kind: "aborted", exitCode: null, stderr: "", command }),
        );
      }
      return new Promise<CommandResult>((resolve, reject) => {
        const child = execFile(
          executable,
          [...preArgs, ...args],
          {
            encoding: "utf8",
            timeout: runOptions.timeoutMs,
            // 不给 SIGTERM 留余地：挂住的 ssh 未必会自己收尾（同 git 执行器）。
            killSignal: "SIGKILL",
            // 后端不挂在控制台上，别让每一条 ssh 都闪一个窗口。
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            runOptions.signal?.removeEventListener("abort", onAbort);
            if (!error) {
              resolve({ stdout, stderr, exitCode: 0 });
              return;
            }
            // 超时之后 Node 先结束子进程、等它的输出管道关掉，才调到这里：走到这里时那个进程已经不在了。
            const timedOut = error.killed === true && runOptions.signal?.aborted !== true;
            const exitCode = typeof error.code === "number" ? error.code : null;
            if (timedOut) options.onTimeout?.({ pid: child.pid });
            const aborted = runOptions.signal?.aborted === true;
            const classified = aborted ? "aborted" : classifyFailure(exitCode, stderr, timedOut);
            // 有 error 却分类成 ok 只可能是内部对不上：按远端没跑成处理，不把 ok 当失败 kind 往下传。
            const kind: ExecutorFailure = classified === "ok" ? "remote_failed" : classified;
            reject(
              new ExecutorError({
                kind,
                exitCode,
                stderr,
                command,
                // 起不来（找不到 ssh 可执行文件）时点名它：日志里一眼看得出是配置的错（设计 06a）。
                detail:
                  kind === "unavailable" && error.code !== "number"
                    ? `找不到可执行文件 ${executable}：${error.message}`
                    : undefined,
                cause: error,
              }),
            );
          },
        );
        // 给了 signal 就同时监听它：被中止时收掉进程。回调那一头照 signal 的状态认成 aborted。
        const onAbort = (): void => {
          child.kill("SIGKILL");
        };
        runOptions.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}
