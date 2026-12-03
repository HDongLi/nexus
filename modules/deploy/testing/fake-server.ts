import {
  FAKE_STDERR,
  type CommandResult,
  type Connection,
  type Executor,
  type RunOptions,
} from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { readFile } from "node:fs/promises";
import { scriptOf, type ScriptName } from "../remote.ts";
import type { FakeFiles } from "./fake-files.ts";
import { applyScript, type FakeWorld } from "./fake-effects.ts";
import type { FakeHost, FakeScriptEntry, FakeServerState, FakeServerUpload } from "./fake-types.ts";
import { failure, hangUntilTimeout, sha256OfFile } from "./fake-wait.ts";

/**
 * 假服务器（设计 06b「执行器往下加的三样」第 2 样，2026-11-30）：套在服务器模块假执行器外面的一层。
 * 认得出发布模块的命令（按脚本常量对，scriptOf），认不出的原样交给 base（验活、验证连接照旧走 06a 的假件）。
 *
 * 线上状态是一张表，每个主机一行；命令改了它就跟着变（每支脚本做什么在 fake-effects.ts，形状在 fake-types.ts——
 * 2026-12-01 审查 D-02 之后拆开，只为每个文件不超 400 行）。结局按步骤编排（script 那张表，自上往下第一条对上的算数），
 * 没命中的走 ok；端到端可以让它每次执行命令之前重读一个编排文件（scriptFile），文件不存在就是全 ok。
 *
 * 给了 files 就「落真目录」：取码把传到的包用系统的 tar 解开，切换用真符号链接，构建、迁移真的在目录里跑（sh -c）。
 * 三样都要看这台机器做不做得到（probeFakeFiles）。
 */

export type {
  FakeDeployCall,
  FakeHost,
  FakeOutcome,
  FakeScriptEntry,
  FakeServerState,
  FakeServerUpload,
} from "./fake-types.ts";

export interface FakeServerExecutor {
  executor: Executor;
  state: FakeServerState;
  uploads: FakeServerUpload[];
  /** 编排表：测试往里推；给了 scriptFile 时每次命令之前重读文件，盖在这张表前面。 */
  script: FakeScriptEntry[];
  /** 取（必要时建）一台主机的线上状态：测试照它摆「线上是哪一版」。 */
  host(target: Connection): FakeHost;
  /** 放掉挂着（outcome 是 hang）的命令，让它们照 ok 接着跑；回放了几条。测试看了中途的样子之后调。 */
  releaseHanging(): number;
}

export interface FakeServerOptions {
  base: Executor;
  /** 给了就落真目录（设计 06b 第 3 样）。 */
  files?: FakeFiles;
  now?: () => Date;
  timers?: Timers;
  /** 编排文件：每次执行命令之前重读（端到端的中途改它）。内容是 FakeScriptEntry 的数组；不存在就是空的。 */
  scriptFile?: string;
  script?: FakeScriptEntry[];
}

const newHost = (): FakeHost => ({
  current: null,
  dirs: new Map(),
  complete: new Set(),
  running: false,
  enabledAtBoot: false,
  healthStatus: 200,
  version: "",
  migrations: [],
  unit: null,
});

export function createFakeServerExecutor(options: FakeServerOptions): FakeServerExecutor {
  const { base } = options;
  const now = options.now ?? ((): Date => new Date());
  const timers = options.timers ?? createRealTimers();
  const script: FakeScriptEntry[] = [...(options.script ?? [])];
  const state: FakeServerState = { hosts: new Map(), calls: [] };
  const uploads: FakeServerUpload[] = [];
  const world: FakeWorld = {
    files: options.files,
    now,
    timers,
    uploads,
    order: { value: 0 },
  };
  /** 每条编排条目命中过几次（times 用）：内存里给的按条目认，文件里的按内容认。 */
  const used = new Map<unknown, number>();
  /** 停在闸后面的命令：releaseHanging() 放掉；中途被中止就按中止拒绝。 */
  const holding = new Set<() => void>();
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

  const hostOf = (target: Connection): FakeHost => {
    let host = state.hosts.get(target.host);
    if (host === undefined) {
      host = newHost();
      state.hosts.set(target.host, host);
    }
    return host;
  };

  /** 编排文件每次重读：端到端在中途改它，不用重启后端。读不出（不是合法的 JSON）当空的。 */
  async function pick(
    target: Connection,
    step: ScriptName | "upload",
    commandText: string,
  ): Promise<FakeScriptEntry | undefined> {
    let fromFile: FakeScriptEntry[] = [];
    if (options.scriptFile !== undefined) {
      try {
        fromFile = JSON.parse(await readFile(options.scriptFile, "utf8")) as FakeScriptEntry[];
      } catch {
        fromFile = [];
      }
    }
    // 文件里的条目每读一次都是新对象：「用过几次」按内容记，按对象记永远落不到同一条上（审查 D-11，2026-12-01）。
    const candidates = [
      ...fromFile.map((entry) => ({ entry, key: `file:${JSON.stringify(entry)}` })),
      ...script.map((entry) => ({ entry, key: entry as unknown })),
    ];
    const hit = candidates.find(({ entry, key }) => {
      if (entry.step !== step) return false;
      if (entry.host !== undefined && entry.host !== target.host) return false;
      if (entry.commandIncludes !== undefined && !commandText.includes(entry.commandIncludes))
        return false;
      // 只对前几次生效的条目：用满了就当没有它。
      if (entry.times !== undefined && (used.get(key) ?? 0) >= entry.times) return false;
      used.set(key, (used.get(key) ?? 0) + 1);
      return true;
    });
    return hit?.entry;
  }

  async function upload(
    target: Connection,
    localPath: string,
    remotePath: string,
    runOptions: RunOptions,
  ): Promise<void> {
    const sha256 = await sha256OfFile(localPath);
    uploads.push({ host: target.host, localPath, remotePath, at: now(), sha256 });
    if (runOptions.signal?.aborted) {
      throw failure("aborted", "", null, ["upload", remotePath]);
    }
    const entry = await pick(target, "upload", remotePath);
    const outcome = entry?.outcome ?? "ok";
    const command = ["upload", remotePath];
    if (outcome === "unreachable")
      throw failure("unreachable", FAKE_STDERR.unreachable(target), 255, command);
    if (outcome === "timeout") {
      return hangUntilTimeout(timers, runOptions.signal, runOptions.timeoutMs, command);
    }
    if (outcome === "hang") await hold(runOptions.signal, command);
    // 传文件没有「线上状态」可改：真执行了之后回失败和直接回失败是一回事（传过去这一步已经记在 uploads 里）。
    if (outcome === "fail" || outcome === "failAfter")
      throw failure("remote_failed", entry?.stderr ?? FAKE_STDERR.fail, 1, command);
  }

  return {
    state,
    uploads,
    script,
    host: hostOf,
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
        state.calls.push({ host: target.host, script: name, args, at: now() });
        if (runOptions.signal?.aborted) throw failure("aborted", "", null, command);
        const host = hostOf(target);
        const entry = await pick(target, name, args.join(" "));
        const outcome = entry?.outcome ?? "ok";
        if (outcome === "unreachable") {
          throw failure("unreachable", FAKE_STDERR.unreachable(target), 255, command);
        }
        if (outcome === "timeout") {
          return hangUntilTimeout(timers, runOptions.signal, runOptions.timeoutMs, command);
        }
        // 停在闸后面，releaseHanging() 才接着走（走的是 ok 的路）。
        if (outcome === "hang") await hold(runOptions.signal, command);
        if (outcome === "fail" || outcome === "failAfter") {
          // failAfter：先照脚本改线上状态，再回失败（审查 D-02：切换命令的回执丢了，可服务器已经切了）。
          if (outcome === "failAfter")
            await applyScript(world, host, target, name, args, entry, runOptions);
          return {
            stdout: entry?.stdout ?? "",
            stderr: entry?.stderr ?? FAKE_STDERR.fail,
            exitCode: 1,
          };
        }
        if (entry?.setsVersion !== undefined) host.version = entry.setsVersion;
        return applyScript(world, host, target, name, args, entry, runOptions);
      },
      upload,
      // 2026-12-03 T-0089：发布模块自己不取文件，这一样原样交给底下的执行器（数据工单的假交接件套在外面时会用到）。
      download: (target, remotePath, localPath, runOptions) =>
        base.download(target, remotePath, localPath, runOptions),
    },
  };
}
