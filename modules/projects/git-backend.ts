import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { buildEnv, gitConfigFile } from "./git.ts";

/**
 * 起 `git http-backend` 的执行器（设计 07「模块里怎么分」，2026-12-02）。
 *
 * 和建仓用的 `GitRunner` 是两样东西：那一个把输出整份收成字符串，当不得流式。这一个把子进程的三根管道
 * 交出去，调用方一块一块地灌、一块一块地回（规格 GA-15）。本模块只认 `GitBackend` 这个形状，不认 `child_process`；
 * 测试换成起 `node -e <脚本> --` 的桩。
 *
 * 收进程连树收（规格 GA-18，设计 07「收进程」）。Windows 上 `git http-backend` 是两个进程：`git.exe` 套着
 * `git-http-backend.exe`，后者再起 `git-receive-pack.exe`。`child.kill()` 只收得下 `git.exe`，剩下的活着、
 * 还握着管道，「关闭」事件永远不来（2026-12-02 在开发机上试出来时 `taskkill /T /F` 才收干净）。
 */

export interface GitBackendProcess {
  readonly pid: number | undefined;
  /** 调用方写，写完要 end。 */
  readonly stdin: WritableStream<Uint8Array>;
  /** 先 CGI 头，后正文。 */
  readonly stdout: ReadableStream<Uint8Array>;
  /** 只进日志，永不回给客户端。 */
  readonly stderr: ReadableStream<Uint8Array>;
  /** 一定落定：退出码（POSIX 上被信号结束时是 null，Windows 上 taskkill 结束的是 1）和是不是我们结束的。 */
  readonly exited: Promise<{ code: number | null; killed: boolean }>;
  /** 结束它和它的整棵进程树；幂等；之后 exited 落定。 */
  kill(): void;
}

export interface GitBackend {
  /**
   * 起一个进程。异步的：隔离用的空配置文件第一次用时才建，请求路径上不许同步调用（铁律 10）。
   * 没能起进程（找不到可执行文件）就拒绝。`options.env` 是这一次请求的 CGI 变量，盖在执行器自己的追加项上面。
   */
  start(args: readonly string[], options: { env: NodeJS.ProcessEnv }): Promise<GitBackendProcess>;
}

export interface GitBackendOptions {
  /** 可执行文件，缺省 git。测试换成 node。 */
  executable?: string;
  /** 排在每条命令前面的参数。测试用：`["-e", "<脚本>", "--"]`。 */
  preArgs?: readonly string[];
  /** 追加的环境变量。隔离用的那几个（buildEnv 里设的）永远盖过它。 */
  env?: NodeJS.ProcessEnv;
}

export function createGitBackend(options: GitBackendOptions = {}): GitBackend {
  const executable = options.executable ?? "git";
  const preArgs = options.preArgs ?? [];
  return {
    async start(args, { env }) {
      const child = spawn(executable, [...preArgs, ...args], {
        // 照 createGitRunner 的规矩：不读服务器用户的 git 配置（里面可能写着 http.receivepack、core.hooksPath）。
        env: buildEnv(await gitConfigFile(), { ...options.env, ...env }),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        // POSIX 上另成进程组：收的时候给整组发 SIGKILL，git-http-backend 再起的 receive-pack 也收得掉。
        detached: process.platform !== "win32",
      });
      // 没能起进程：等到 spawn 或者 error，后者原样抛给调用方（它回 500、记日志）。
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      let killed = false;
      // 认 exit 不认 close：close 要等三根管道都关，孙进程握着管道时永远不来。
      const exited = new Promise<{ code: number | null; killed: boolean }>((resolve) => {
        child.once("exit", (code) => resolve({ code, killed }));
        child.once("error", () => resolve({ code: null, killed }));
      });
      // stdio 三根都是管道，所以不会是 null。非对象模式的流交出来的是字节块，不是字符串。
      const stdin = child.stdin as Writable;
      const stdout = child.stdout as Readable;
      const stderr = child.stderr as Readable;
      return {
        pid: child.pid,
        stdin: Writable.toWeb(stdin),
        stdout: Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(stderr) as ReadableStream<Uint8Array>,
        exited,
        kill() {
          if (killed) return;
          killed = true;
          if (child.pid === undefined || child.exitCode !== null) return;
          if (process.platform === "win32") {
            // 连树收：异步起，不等它。taskkill 自己起不来、或者回非零，退回只收直系的那一个。
            const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              windowsHide: true,
              stdio: "ignore",
            });
            killer.once("error", () => child.kill("SIGKILL"));
            killer.once("exit", (code) => {
              if (code !== 0) child.kill("SIGKILL");
            });
            return;
          }
          // 给整个进程组发信号；组已经不在了（它自己退了）就只收直系的。
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        },
      };
    },
  };
}
