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
import {
  extractTar,
  makeLink,
  mkdirP,
  readLink,
  removePath,
  shellIn,
  type FakeFiles,
} from "./fake-files.ts";
import { basename, failure, hangUntilTimeout, sha256OfFile, waitMs } from "./fake-wait.ts";

/**
 * 假服务器（设计 06b「执行器往下加的三样」第 2 样，2026-11-30）：套在服务器模块假执行器外面的一层。
 * 认得出发布模块的命令（按脚本常量对，scriptOf），认不出的原样交给 base（验活、验证连接照旧走 06a 的假件）。
 *
 * 线上状态是一张表，每个主机一行；命令改了它就跟着变：切换改 current、重启改 running、list 回 migrations、
 * apply 把它清空、收尾真删目录。结局按步骤编排（script 那张表，自上往下第一条对上的算数），没命中的走 ok；
 * 端到端可以让它每次执行命令之前重读一个编排文件（scriptFile），文件不存在就是全 ok。
 *
 * 给了 files 就「落真目录」：取码把传到的包用系统的 tar 解开，切换用真符号链接，构建、迁移真的在目录里跑（sh -c）。
 * 三样都要看这台机器做不做得到（probeFakeFiles）。
 */

/**
 * 一条命令可以编排的结局。timeout 是一直挂到 timeoutMs 到、按超时拒绝（验每一步的时限）；
 * hang 是停在闸后面，releaseHanging() 才照 ok 接着跑（验「发到一半时线上是什么样」）。
 */
export type FakeOutcome = "ok" | "fail" | "timeout" | "hang" | "unreachable";

/** 一条命令可以编排的结局。step 是哪一步的脚本；commandIncludes 再按参数里的命令细分的（列出迁移、执行迁移共用一支）。 */
export interface FakeScriptEntry {
  host?: string;
  /** upload 是传文件那条（不是脚本常量，按真实现的命令认）。 */
  step: ScriptName | "upload";
  commandIncludes?: string;
  outcome: FakeOutcome;
  /** ok、fail 时回的标准输出（不给按线上状态生成）。 */
  stdout?: string;
  /** fail 时的标准错误原文（测试验它一个字不进接口）。 */
  stderr?: string;
  /** 健康检查：等这么多毫秒才回 200（裁决第 3 题的 okAfterMs，用注入的定时器计时）。 */
  okAfterMs?: number;
  /** 执行迁移那条：跑完把待执行清空。 */
  clearsMigrations?: boolean;
  /** 这一条只对前这么多次命中的命令生效（缺省每次都生效）：比如「健康检查只头一次不回」，之后的走后面的条目或 ok。 */
  times?: number;
  /** 命中这一条的命令真跑成时，线上状态的自报版本先换成它（健康检查、状态命令回的都是它，之后的命令沿用）；失败、连不上、挂住不动。端到端只能经编排文件指挥假服务器，发成那一刻读到哪个版本靠它摆（2026-11-30 真机实弹后加）。 */
  setsVersion?: string;
}

/** 一台主机的线上状态。 */
export interface FakeHost {
  /** 「当前」指向的相对目标（releases/<编号>）；没有是 null。 */
  current: string | null;
  /** 服务器上有过的目录：远端路径 → 建立的先后序号。 */
  dirs: Map<string, number>;
  /** 解开核对过的发布目录。 */
  complete: Set<string>;
  running: boolean;
  enabledAtBoot: boolean;
  /** 健康路径回的状态码；200 是健康。 */
  healthStatus: number;
  /** 健康响应里自报的版本；空串是没有。 */
  version: string;
  /** list 那条命令回的待执行迁移，一行一个。 */
  migrations: string[];
  /** 上次写上去的服务单元全文。 */
  unit: string | null;
}

export interface FakeDeployCall {
  host: string;
  script: ScriptName;
  args: string[];
  at: Date;
}

export interface FakeServerState {
  hosts: Map<string, FakeHost>;
  /** 收到的每一条发布模块的命令（不含交给 base 的那些）。 */
  calls: FakeDeployCall[];
}

/** 传过去的一个文件：连同平台这边那份的散列（取码那一步核对用）。 */
export interface FakeServerUpload {
  host: string;
  localPath: string;
  remotePath: string;
  at: Date;
  sha256: string;
}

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
  let order = 0;
  /** 每条编排条目命中过几次（times 用）。 */
  const used = new Map<FakeScriptEntry, number>();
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
    return [...fromFile, ...script].find((entry) => {
      if (entry.step !== step) return false;
      if (entry.host !== undefined && entry.host !== target.host) return false;
      if (entry.commandIncludes !== undefined && !commandText.includes(entry.commandIncludes))
        return false;
      // 只对前几次生效的条目：用满了就当没有它。
      if (entry.times !== undefined && (used.get(entry) ?? 0) >= entry.times) return false;
      used.set(entry, (used.get(entry) ?? 0) + 1);
      return true;
    });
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
    if (outcome === "fail")
      throw failure("remote_failed", entry?.stderr ?? FAKE_STDERR.fail, 1, command);
  }

  /** 这一支脚本在线上做的事（落真目录的几支同时动文件系统），回它正常的输出。 */
  async function apply(
    host: FakeHost,
    target: Connection,
    name: ScriptName,
    args: readonly string[],
    entry: FakeScriptEntry | undefined,
    runOptions: RunOptions,
  ): Promise<CommandResult> {
    const files = options.files;
    switch (name) {
      case "mkdir": {
        const dir = args[0] ?? "";
        if (files !== undefined) await mkdirP(files, dir);
        order += 1;
        host.dirs.set(dir, order);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "fetch": {
        const [dir = "", incoming = "", expected = ""] = args;
        const uploaded = uploads.find(
          (item) => item.host === target.host && item.remotePath === incoming,
        );
        if (uploaded === undefined)
          return { stdout: "", stderr: "nexus-fetch: package missing", exitCode: 3 };
        if (uploaded.sha256 !== expected) {
          return { stdout: "", stderr: "nexus-fetch: checksum mismatch", exitCode: 4 };
        }
        if (files !== undefined) await extractTar(files, uploaded.localPath, dir);
        host.complete.add(dir);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "step": {
        const [dir = "", command = ""] = args;
        if (files !== undefined && entry?.stdout === undefined) {
          return shellIn(files, dir, command, {
            timeoutMs: runOptions.timeoutMs,
            signal: runOptions.signal,
          });
        }
        if (entry?.clearsMigrations === true) host.migrations = [];
        return { stdout: entry?.stdout ?? host.migrations.join("\n"), stderr: "", exitCode: 0 };
      }
      case "switch": {
        const [projectDir = "", linkTarget = ""] = args;
        if (files !== undefined) await makeLink(files, `${projectDir}/current`, linkTarget);
        host.current = linkTarget;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "discard": {
        const dir = args[0] ?? "";
        if (files !== undefined) {
          await removePath(files, dir);
          await removePath(files, `${dir}.incoming`);
        }
        host.dirs.delete(dir);
        host.complete.delete(dir);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "unit": {
        const text = args[1] ?? "";
        if (host.unit === text) return { stdout: "unchanged\n", stderr: "", exitCode: 0 };
        host.unit = text;
        host.enabledAtBoot = true;
        return { stdout: "written\n", stderr: "", exitCode: 0 };
      }
      case "restart": {
        host.running = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "status": {
        const lines: string[] = [];
        for (let index = 0; index + 2 < args.length; index += 3) {
          lines.push(
            `${String(index / 3)}\t${host.running ? "active" : "inactive"}\t${host.enabledAtBoot ? "enabled" : "disabled"}\t${String(host.healthStatus)}\t${host.version}`,
          );
        }
        return {
          stdout: entry?.stdout ?? `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`,
          stderr: "",
          exitCode: 0,
        };
      }
      case "health": {
        // 第几秒通过按注入的时钟算：测试拨表，这里读到的就是拨过的数。
        const startedAt = now().getTime();
        if (entry?.okAfterMs !== undefined) {
          await waitMs(timers, runOptions.signal, entry.okAfterMs, ["health"]);
        }
        if (host.healthStatus !== 200) return { stdout: "", stderr: "", exitCode: 1 };
        const seconds = Math.round((now().getTime() - startedAt) / 1_000);
        return { stdout: `${String(seconds)}\t${host.version}\n`, stderr: "", exitCode: 0 };
      }
      case "prune": {
        const projectDir = args[0] ?? "";
        const releasesDir = `${projectDir}/releases`;
        const currentDir = host.current === null ? undefined : `${projectDir}/${host.current}`;
        const sorted = [...host.dirs.entries()]
          .filter(
            ([dir]) =>
              dir.startsWith(`${releasesDir}/`) && !dir.endsWith(".incoming") && dir !== currentDir,
          )
          .sort((a, b) => b[1] - a[1]);
        const keep = new Set(
          [currentDir, sorted[0]?.[0]].filter((dir): dir is string => dir !== undefined),
        );
        const removed: string[] = [];
        for (const [dir] of host.dirs) {
          if (!dir.startsWith(`${releasesDir}/`) || keep.has(dir)) continue;
          if (files !== undefined) await removePath(files, dir);
          host.dirs.delete(dir);
          host.complete.delete(dir);
          removed.push(`removed ${basename(dir)}`);
        }
        return {
          stdout: entry?.stdout ?? (removed.length > 0 ? `${removed.join("\n")}\n` : ""),
          stderr: "",
          exitCode: 0,
        };
      }
      case "readlink": {
        const projectDir = args[0] ?? "";
        const real =
          files === undefined ? undefined : await readLink(files, `${projectDir}/current`);
        const current = real ?? host.current;
        return current === null || current === undefined
          ? { stdout: "", stderr: "", exitCode: 1 }
          : { stdout: `${current}\n`, stderr: "", exitCode: 0 };
      }
    }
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
        if (outcome === "fail") {
          return {
            stdout: entry?.stdout ?? "",
            stderr: entry?.stderr ?? FAKE_STDERR.fail,
            exitCode: 1,
          };
        }
        if (entry?.setsVersion !== undefined) host.version = entry.setsVersion;
        return apply(host, target, name, args, entry, runOptions);
      },
      upload,
    },
  };
}
