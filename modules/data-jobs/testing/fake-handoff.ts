import { copyFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ExecutorError,
  FAKE_STDERR,
  type CommandResult,
  type Connection,
  type Executor,
  type RunOptions,
} from "@nexus/servers";
import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import { scriptOf, type ScriptName } from "../remote.ts";
import { underRoot } from "./project-server.ts";

/**
 * 假的交接执行器（设计 09「testing/fake-handoff.ts」，2026-12-03 T-0089）：套在服务器模块假执行器外面的一层。
 * 认得出本模块的四支脚本（按脚本常量对，scriptOf）和两个传文件命令（nexus-upload、nexus-download），
 * 认不出的原样交给 base（验活、验证连接照旧走 06a 的假件）。交接目录落真目录：脚本参数里服务器上的绝对路径
 * 换到 handoffRoot 下，参考工程也拿同一个 handoffRoot 换路径——于是「传路径不搬字节」在测试里是真的。
 *
 * 「调」那一步真的向参考工程发 HTTP：请求体从交接目录里的请求体文件读（和真脚本一样从文件进），
 * 带契约里的两个请求头（这里按契约独立写，不从 CALL_SCRIPT 里抄）；回的输出和真脚本同一个形状——
 * 正文在前、状态码在最后一行；连不上退出 3；没带回状态码的空回应是 000。
 * 参考工程的端口：portFile 给了就读它（端到端：小抄起好服务后写 `{ port }`，没有这个文件就演连不上）；
 * 不给就用脚本参数里的端口（集成测试：部署声明里的端口就是参考工程的端口）。
 * 结局先看 script（一张「匹配加结局」的表，自上往下第一条对上的算数），没命中走 ok。失败一律拒绝成 ExecutorError。
 */

export type FakeHandoffOutcome = "ok" | "unreachable" | "timeout" | "auth_rejected";

export interface FakeHandoffEntry {
  step?: ScriptName | "upload" | "download";
  /** 命令参数或远端路径里含这个串才命中。 */
  includes?: string;
  outcome: FakeHandoffOutcome;
}

export interface FakeHandoffOptions {
  base: Executor;
  /** 平台的暂存根（请求体文件传上去之前在这里）。 */
  stagingRoot?: string;
  /** 交接目录落真目录的根：服务器上的 `/a/b` 落到 `<handoffRoot>/a/b`。 */
  handoffRoot: string;
  /** 参考工程端口的文件（`{ "port": 1234 }`）；不给就用脚本参数里的端口。 */
  portFile?: string;
  now?: () => Date;
  timers?: Timers;
  script?: FakeHandoffEntry[];
}

export interface FakeHandoff {
  executor: Executor;
  /** 三类记录（脚本、送文件、取文件）各带次序号，共用一个计数：验「备目录在第一次传文件之前」这类先后（审查 D-03）。 */
  /** 四支脚本收到的每一条：脚本名、参数、时刻、次序号。 */
  calls: Array<{ script: ScriptName; args: string[]; at: Date; seq: number }>;
  /** 送文件的每一条：本地路径、远端路径、时刻、次序号。 */
  uploads: Array<{ localPath: string; remotePath: string; at: Date; seq: number }>;
  /** 取文件的每一条：远端路径、本地路径、时刻、次序号。 */
  downloads: Array<{ remotePath: string; localPath: string; at: Date; seq: number }>;
  /** 编排表：测试往里推。 */
  script: FakeHandoffEntry[];
  /** 读交接目录里的一个文件（按服务器上的路径）；不在回 undefined。 */
  read(remotePath: string): Promise<Buffer | undefined>;
}

export function createFakeHandoffExecutor(options: FakeHandoffOptions): FakeHandoff {
  const { base, handoffRoot } = options;
  const now = options.now ?? ((): Date => new Date());
  const timers = options.timers ?? createRealTimers();
  const script: FakeHandoffEntry[] = [...(options.script ?? [])];
  const calls: FakeHandoff["calls"] = [];
  const uploads: FakeHandoff["uploads"] = [];
  const downloads: FakeHandoff["downloads"] = [];
  let seq = 0;
  const local = underRoot(handoffRoot);

  const failure = (
    kind: ExecutorError["kind"],
    stderr: string,
    exitCode: number | null,
    command: readonly string[],
  ) => new ExecutorError({ kind, stderr, exitCode, command });

  function pick(step: NonNullable<FakeHandoffEntry["step"]>, text: string): FakeHandoffOutcome {
    const entry = script.find(
      (item) =>
        (item.step === undefined || item.step === step) &&
        (item.includes === undefined || text.includes(item.includes)),
    );
    return entry?.outcome ?? "ok";
  }

  /** 挂到 timeoutMs 到按超时拒绝；中途被中止就按中止拒绝（和服务器模块假件同一个办法，用注入的 timers 计时）。 */
  function hangUntilTimeout(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    command: readonly string[],
  ): Promise<never> {
    return new Promise((_resolve, reject) => {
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

  async function settle<T>(
    outcome: FakeHandoffOutcome,
    target: Connection,
    command: readonly string[],
    runOptions: RunOptions,
    work: () => Promise<T>,
  ): Promise<T> {
    if (runOptions.signal?.aborted) throw failure("aborted", "", null, command);
    if (outcome === "unreachable")
      throw failure("unreachable", FAKE_STDERR.unreachable(target), 255, command);
    if (outcome === "auth_rejected")
      throw failure("auth_rejected", FAKE_STDERR.authRejected(target), 255, command);
    if (outcome === "timeout")
      return hangUntilTimeout(runOptions.timeoutMs, runOptions.signal, command);
    return work();
  }

  async function call(args: string[], runOptions: RunOptions): Promise<CommandResult> {
    const [rawPort, path, bodyFile, limit] = args;
    let port = Number(rawPort);
    if (options.portFile !== undefined) {
      try {
        port = (JSON.parse(await readFile(options.portFile, "utf8")) as { port: number }).port;
      } catch {
        // 没有这个文件：演连不上（端到端的小抄还没起服务）。
        return { stdout: "", stderr: "fake handoff: project port file missing", exitCode: 3 };
      }
    }
    const text = await readFile(local(String(bodyFile)), "utf8");
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    runOptions.signal?.addEventListener("abort", onAbort, { once: true });
    // 工具自己的时限（脚本里的 $4）用注入的 timers 计时：测试拨表就收，不真等 30 分钟。到点了按真脚本的样子退出 4。
    let expired = false;
    const onDeadline = (): void => {
      expired = true;
      controller.abort();
    };
    const deadline = timers.set(onDeadline, Number(limit) * 1_000);
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}${String(path)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nexus-user": "nexus-queue",
          "x-nexus-role": "admin",
        },
        body: text,
        signal: controller.signal,
      });
      const body = (await response.text()).slice(0, 4096);
      return { stdout: `${body}\n${String(response.status)}\n`, stderr: "", exitCode: 0 };
    } catch {
      if (expired) return { stdout: "", stderr: "fake handoff: tool timeout", exitCode: 4 };
      return { stdout: "", stderr: "fake handoff: connect refused", exitCode: 3 };
    } finally {
      timers.clear(deadline);
      runOptions.signal?.removeEventListener("abort", onAbort);
    }
  }

  const executor: Executor = {
    get configured() {
      return base.configured;
    },
    async run(target, command, runOptions) {
      const name = scriptOf(command);
      if (name === undefined) return base.run(target, command, runOptions);
      const args = command.slice(4);
      calls.push({ script: name, args: [...args], at: now(), seq: (seq += 1) });
      const outcome = pick(name, args.join(" "));
      const exit = async (code: number): Promise<CommandResult> => {
        if (code !== 0)
          throw failure("remote_failed", "fake handoff: script failed", code, command);
        return { stdout: "nexus-fake-handoff: ok\n", stderr: "", exitCode: 0 };
      };
      return settle(outcome, target, command, runOptions, async () => {
        switch (name) {
          case "mkdir":
            // 第二个参数（请求体文件的子目录）可省；两个都建（2026-12-03 审查 D-01、D-03）。
            for (const arg of args) await mkdir(local(String(arg)), { recursive: true });
            return exit(0);
          case "remove":
            await rm(local(String(args[0])), { recursive: true, force: true });
            return exit(0);
          case "stat": {
            try {
              const info = await stat(local(String(args[0])));
              return exit(info.size > 0 ? 0 : 4);
            } catch {
              return exit(3);
            }
          }
          case "call": {
            // 回的输出和真脚本同一个形状：正文在前、状态码在最后一行。
            const result = await call(args, runOptions);
            if (result.exitCode !== 0)
              throw failure("remote_failed", result.stderr, result.exitCode, command);
            return result;
          }
        }
      });
    },
    async upload(target, localPath, remotePath, runOptions) {
      const outcome = pick("upload", remotePath);
      uploads.push({ localPath, remotePath, at: now(), seq: (seq += 1) });
      await settle(outcome, target, ["upload", remotePath], runOptions, async () => undefined);
      // 父目录不在就失败，和真的 `cat > 路径` 一样：交接目录要平台自己建（② 备目录那一步），
      // 假件不替平台建（2026-12-03 审查 D-03：原先这里替平台建了，备目录那一步改坏了没人知道）。
      const parent = dirname(local(remotePath));
      if (
        !(await stat(parent).then(
          (info) => info.isDirectory(),
          () => false,
        ))
      ) {
        throw failure("remote_failed", "fake handoff: parent directory missing", 1, [
          "upload",
          remotePath,
        ]);
      }
      await copyFile(localPath, local(remotePath));
    },
    async download(target, remotePath, localPath, runOptions) {
      const outcome = pick("download", remotePath);
      downloads.push({ remotePath, localPath, at: now(), seq: (seq += 1) });
      await settle(outcome, target, ["download", remotePath], runOptions, async () => undefined);
      await mkdir(dirname(localPath), { recursive: true });
      await copyFile(local(remotePath), localPath);
    },
  };

  return {
    executor,
    calls,
    uploads,
    downloads,
    script,
    read: (remotePath) => readFile(local(remotePath)).catch(() => undefined),
  };
}
