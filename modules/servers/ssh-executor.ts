import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { createDownloader } from "./ssh-download.ts";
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
 *
 * 2026-11-30 第二波加 upload（设计 06b「执行器往下加的三样」，只增）：同一条连接上的 `cat > 路径`，文件经标准输入流进去。
 * run 一字不动。
 *
 * 2026-12-02（T-0071）：run 起的子进程一启动就关上标准输入（原因见 ssh 里关输入那一段）；upload 不动。
 *
 * 2026-12-03（T-0089，设计 09「模块边界」裁决 9）加 download（只增）：同一条连接上的 `cat`，标准输出经管道落进
 * 本地文件，实现在 ssh-download.ts（直接起子进程、不整份收进内存，所以不走上面那个 ssh()）。run、upload 一字不动。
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
  /**
   * 一回命令的标准输出、标准错误各留多少字节，缺省 DEFAULT_MAX_BUFFER。测试把它调小，不用真写几十 MiB 才超限。
   * 平台的配置里没有对应它的配置项：运行时用的就是缺省值（2026-11-30）。
   */
  maxBuffer?: number | undefined;
}

/**
 * 一回命令的标准输出（或标准错误）的上限：64 MiB（2026-11-30 审查 D-02，随第二波交付）。
 * Node 的缺省是 1 MiB，超了由它收掉进程、没有退出码：第一波只跑 true 碰不到，第二波的构建一步
 * 动辄几 MiB 输出，构建成功会被报成「平台用不了连服务器的工具」。64 MiB 是「构建日志的量级再留一个数量级」：
 * 真超过它的多半是远端刷屏，那时按 remote_failed 落定（见 ssh 里的分类），不当超时、不当平台坏了。
 */
export const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * 一条 ssh 命令的参数（不含开头的 ssh），每一样都有来历（设计 06a 的参数表）：
 * -F none 不读任何配置文件；-i 和 IdentitiesOnly=yes 只用这一把钥匙；BatchMode=yes 不许停下来问口令；
 * accept-new 加平台自己的 known_hosts：第一次连把主机密钥记下，之后变了就拒绝（裁决第 1 题）；
 * UserKnownHostsFile 的值用双引号括起来：ssh 的这一项按空白分隔、可以给多个文件（ssh_config 手册），
 * 数据目录带空白时不括会被当成两个文件（2026-11-30 审查 D-06；-o 的参数和配置文件走同一个解析器，
 * 括了引号算一个文件。路径里再带双引号的没法表示——那不是平台的数据目录该有的样子，不防）；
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
    `UserKnownHostsFile="${options.knownHostsFile}"`,
    "-p",
    String(target.port),
    "-l",
    target.user,
    "--",
    target.host,
    joinRemoteCommand(command),
  ];
}

/**
 * 传文件在远端跑的那条命令（设计 06b）：`sh -c 'cat > "$1"' nexus-upload <远端路径>`。
 * 远端路径是 `$1`，由执行器按远端 shell 的规则加引号后才拼上去，带空格也不散。
 * 不用系统的 scp、sftp：那是第二个可执行文件，启动时要多校验一样、失败分类多一套；
 * `cat` 重定向只有一种失败形态，沿用 run 的整张分类表（裁决见设计 06b）。纯函数。
 */
export function uploadCommand(remotePath: string): string[] {
  return ["sh", "-c", 'cat > "$1"', "nexus-upload", remotePath];
}

export function createSshExecutor(options: SshExecutorOptions): Executor {
  const keyFile = options.keyFile;
  const executable = options.executable ?? "ssh";
  const preArgs = options.preArgs ?? [];
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;

  /** 上限的人话：整数 MiB 写 MiB，不然写字节。 */
  const describeLimit = (bytes: number): string =>
    bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} 字节`;

  /**
   * 起一回 ssh：run 和 upload 共用（选项一字不差、结局同一张分类表）。
   * feed 给了就把文件流进子进程的标准输入（upload）；不给就是 run。
   * feed 手里的 fail 是「平台这边就坏了」：调了它，这一回的结局按平台自己的问题报，不冒充超时。
   */
  function ssh(
    target: Connection,
    command: readonly string[],
    runOptions: RunOptions,
    feed?: ((child: ChildProcess, fail: (err: Error) => void) => void) | undefined,
  ): Promise<CommandResult> {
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
    const args = buildSshArgs({ keyFile, knownHostsFile: options.knownHostsFile }, target, command);
    // 来的时候已经中止了：不起进程。
    if (runOptions.signal?.aborted === true) {
      return Promise.reject(
        new ExecutorError({ kind: "aborted", exitCode: null, stderr: "", command }),
      );
    }
    return new Promise<CommandResult>((resolve, reject) => {
      // 平台这边读不了要传的文件时记下的原因（每一回各记各的，两条上传同时跑不串台）：子进程收掉之后按它报。
      let localFailure: Error | undefined;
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
          // 不给就是 Node 的缺省 1 MiB：构建一步的输出会超，超了被它收掉进程、没有退出码（审查 D-02）。
          maxBuffer,
        },
        (error, stdout, stderr) => {
          runOptions.signal?.removeEventListener("abort", onAbort);
          if (!error) {
            resolve({ stdout, stderr, exitCode: 0 });
            return;
          }
          // 平台这边就坏了：进程是我们自己收的，不是超时。按平台自己的问题报，不冒充 timed_out。
          if (localFailure !== undefined) {
            reject(
              new ExecutorError({
                kind: "unavailable",
                exitCode: null,
                stderr: "",
                command,
                detail: `读不了要传的文件：${localFailure.message}`,
                cause: localFailure,
              }),
            );
            return;
          }
          // 输出超过上限：进程是 Node 为这件事收的（error.killed 是真、code 不是数字），进程还没退时也会这样。
          // 先认它，再判超时——不然会被错认成 timed_out；也不并进 unavailable（那是「起不来」）（审查 D-02）。
          const overLimit = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          // 超时之后 Node 先结束子进程、等它的输出管道关掉，才调到这里：走到这里时那个进程已经不在了。
          const timedOut =
            !overLimit && error.killed === true && runOptions.signal?.aborted !== true;
          const exitCode = typeof error.code === "number" ? error.code : null;
          if (timedOut) options.onTimeout?.({ pid: child.pid });
          const aborted = runOptions.signal?.aborted === true;
          const classified = aborted ? "aborted" : classifyFailure(exitCode, stderr, timedOut);
          // 有 error 却分类成 ok 只可能是内部对不上：按远端没跑成处理，不把 ok 当失败 kind 往下传。
          const kind: ExecutorFailure = aborted
            ? "aborted"
            : overLimit || classified === "ok"
              ? "remote_failed"
              : classified;
          reject(
            new ExecutorError({
              kind,
              exitCode,
              stderr,
              command,
              // 起不来（找不到 ssh 可执行文件）时点名它：日志里一眼看得出是配置的错（设计 06a）。
              // 只在真是这一类时说：没有数字的退出码、也不是输出超限（原先写成 !== "number"，恒真；审查 D-02）。
              detail: overLimit
                ? `输出超过上限（${describeLimit(maxBuffer)}）`
                : kind === "unavailable" && typeof error.code !== "number"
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
      if (feed === undefined) {
        // run：子进程一起来就关上它的标准输入（T-0071，2026-12-02）。
        // execFile 把三个标准流都接成管道，run 这条路原先从来不关标准输入——它成了子进程眼里一根「永不结束的管道」。
        // Windows 自带的 ssh 客户端（OpenSSH_for_Windows_9.5p2）在这种输入下，远端命令跑完后经常不退出：
        // 同一条命令、同一条钥匙、同一个目标，开发服务器上的对照实验——输入管道一直开着：6 次里 4 次卡住、每次都等到
        // 15 秒被收掉；启动后立刻关掉输入管道：6 次全退、每次 0.5 到 1 秒。平台的验活探测、验证连接、发布里的每一条
        // 远端命令都走 run，所以探测约一半挂满超时、服务器页时通时断。run 不需要给 ssh 喂任何东西（命令在参数里），
        // 关上是对的；upload 那一支不动——文件内容要经标准输入流进去、流完才结束。
        // child.stdin 在 execFile 下一定有，仍按可能为空、可能已销毁处理：关不上不是这一回的失败，结局照旧看子进程。
        const stdin = child.stdin;
        if (stdin !== null && !stdin.destroyed) stdin.end();
      } else {
        feed(child, (err) => {
          localFailure = err;
          child.kill("SIGKILL");
        });
      }
    });
  }

  return {
    get configured() {
      return keyFile !== undefined;
    },
    run: (target, command, runOptions) => ssh(target, command, runOptions),
    upload(target, localPath, remotePath, runOptions): Promise<void> {
      return ssh(target, uploadCommand(remotePath), runOptions, (child, fail) => {
        const stdin = child.stdin;
        if (stdin === null) {
          fail(new Error("子进程没有标准输入"));
          return;
        }
        // 不在内存里整份缓冲：文件经流进子进程的标准输入，多大的包都只占一小段管道。
        const source = createReadStream(localPath);
        source.on("error", (err: Error) => {
          // 文件打不开：收掉 ssh（它已经在等标准输入），结局按平台自己的问题报。
          fail(err);
        });
        // ssh 先退了（连不上、认不过钥匙）：往它的标准输入写不进去不是新的失败，结局看子进程的退出码。
        stdin.on("error", () => source.destroy());
        child.on("exit", () => source.destroy());
        source.pipe(stdin);
      }).then(() => undefined);
    },
    download: createDownloader({
      keyFile,
      executable,
      preArgs,
      maxBuffer,
      buildArgs: (target, command) =>
        buildSshArgs(
          { keyFile: keyFile ?? "", knownHostsFile: options.knownHostsFile },
          target,
          command,
        ),
      onTimeout: options.onTimeout,
    }),
  };
}
