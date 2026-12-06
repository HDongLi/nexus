import {
  ExecutorError,
  FAKE_STDERR,
  type CommandResult,
  type Connection,
  type Executor,
  type ExecutorFailure,
} from "@nexus/servers";
import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import { readFile } from "node:fs/promises";
import { LIST_SEPARATOR, scriptOf } from "../remote.ts";
import { looksLikeDatabase } from "../schemas.ts";

/**
 * 数据服务器（设计 13「术语」的数据服务器、文件表 testing/fake-data-server.ts，2026-12-04 T-0097）：套在服务器模块假执行器
 * 外面的一层假件，认得出本模块的两支脚本（按脚本常量对，scriptOf），认不出的原样交给 base（验活、验证连接照旧走 06a 的假件）。
 * 按一张表演回应——每台主机、每个落点（按工程编号）的每条路径长什么样、发布目录顶层有什么；结局可编排。
 * **演的是脚本的规矩**（十三格的行、nocurrent/finding/unreadable、封顶、白名单）：假件和真件同一个契约，真脚本本身
 * 由 apps/api 的 data-map-probe 拿系统的 sh 对着真目录跑（AGENTS.md 2026-11-30 的教训）。
 *
 * 编排表（script）自上往下第一条对上的算数，没命中的走 ok；给了 worldFile 就每次命令之前重读它（端到端的中途改，
 * 小抄写文件；不存在就是全缺省——每条路径都在、大小是固定的）。文件里的条目按内容认「用过几次」（times）。
 */

/** 一条声明路径在服务器上的样子。不给的字段取缺省：在、文件 4096 字节、目录、修改时刻是现在。 */
export interface FakeDataPath {
  state?: "present" | "missing" | "unreadable";
  /** unreadable 的原因；缺省 permission。 */
  reason?: "permission" | "other";
  /** 实际是不是目录；缺省照声明的 kind。声明是文件实际是目录的用例靠它。 */
  isDir?: boolean;
  size?: number;
  /** 纪元秒或 ISO 8601；缺省现在。 */
  modifiedAt?: number | string;
  /** 三个侧车各在不在；不给的格是 null（不在）。 */
  sidecars?: { wal?: FakeSidecar | null; shm?: FakeSidecar | null; journal?: FakeSidecar | null };
}
export interface FakeSidecar {
  size: number;
  modifiedAt?: number | string;
}

/** 发布目录顶层的一项：目录、多大；unreadable 是量不到（权限不够）；symlink、file 都跳过。 */
export interface FakeDataTop {
  name: string;
  sizeBytes?: number;
  unreadable?: boolean;
  symlink?: boolean;
  file?: boolean;
}

/** 一个落点在服务器上的样子：声明的路径、发布目录的顶层；current 假是「当前」不在了。 */
export interface FakeDataLocation {
  paths?: Record<string, FakeDataPath>;
  top?: FakeDataTop[];
  current?: boolean;
}

export type FakeDataOutcomeKind =
  | "ok"
  | "fail"
  | "timeout"
  | "hang"
  | "unreachable"
  | "auth_rejected"
  | "host_unknown"
  | "host_key_mismatch";

/** 一条命令可以编排的结局（同发布模块假服务器的含义）：stdout 给了就原样回（验「读不懂的输出」和「不外漏原文」）。 */
export interface FakeDataEntry {
  host?: string;
  script?: "measure" | "audit";
  outcome: FakeDataOutcomeKind;
  stdout?: string;
  stderr?: string;
  times?: number;
}

export interface FakeDataCall {
  host: string;
  script: "measure" | "audit";
  args: string[];
  at: Date;
}

/** 编排文件的内容（worldFile）：两段——每台主机上每个落点的样子、结局的编排表；每次命令之前重读。 */
export interface FakeDataWorldFile {
  hosts?: Record<string, Record<string, FakeDataLocation>>;
  script?: FakeDataEntry[];
}

export interface FakeDataServer {
  executor: Executor;
  /** 收到的每一条本模块的命令。 */
  calls: FakeDataCall[];
  /** 编排表：测试往里推。 */
  script: FakeDataEntry[];
  /** 取（必要时建）一处落点的样子：测试照它摆「这台机器上这个工程的数据长什么样」。 */
  location(host: string, projectId: string): FakeDataLocation;
  /** 放掉挂着（outcome 是 hang）的命令；回放了几条。 */
  releaseHanging(): number;
}

export interface FakeDataOptions {
  base: Executor;
  now?: () => Date;
  timers?: Timers;
  worldFile?: string;
  script?: FakeDataEntry[];
}

const failure = (
  kind: ExecutorFailure,
  stderr: string,
  exitCode: number | null,
  command: readonly string[],
): ExecutorError => new ExecutorError({ kind, stderr, exitCode, command });

/** 仿服务器模块假执行器的那几种拒绝（标准错误是仿 OpenSSH 的英文固定串，分类靠认它们）。 */
function rejected(
  kind: Exclude<FakeDataOutcomeKind, "ok" | "fail" | "timeout" | "hang">,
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

const epochOf = (value: number | string | undefined, now: Date): number =>
  typeof value === "number"
    ? value
    : value === undefined
      ? Math.floor(now.getTime() / 1000)
      : Math.floor(new Date(value).getTime() / 1000);

/**
 * 一个侧车那两格：在就是「大小⇥时刻」，不在是一个制表符（两格都空）——和 MEASURE_SCRIPT 用 nexus_size、nexus_mtime
 * 量 `-wal` 等三个侧车、由 nexus_row 排成格的规矩一样（2026-12-04 审查：原注释写的是脚本里没有的 nexus_sidecar）。
 */
function sidecarFields(sidecar: FakeSidecar | null | undefined, now: Date): string {
  if (sidecar === undefined || sidecar === null) return "\t";
  return `${String(sidecar.size)}\t${String(epochOf(sidecar.modifiedAt, now))}`;
}

type WorldOf = (projectId: string) => FakeDataLocation | undefined;

/** 仿 MEASURE_SCRIPT：每条路径一行十三格。参数是整条命令的参数（每个落点一组：数据根、条数、每条两个）。 */
function measureOutput(args: readonly string[], worldOf: WorldOf, now: Date): string {
  const lines: string[] = [];
  let group = 0;
  let cursor = 0;
  while (cursor + 1 < args.length) {
    // 数据根目录 <应用根>/<工程编号>/data：倒数第二段是工程编号。
    const projectId = (args[cursor] ?? "").split("/").at(-2) ?? "";
    const count = Number(args[cursor + 1]);
    cursor += 2;
    const world = worldOf(projectId);
    for (let index = 0; index < count; index += 1) {
      const kind = args[cursor] ?? "";
      const rel = args[cursor + 1] ?? "";
      cursor += 2;
      const entry = world?.paths?.[rel] ?? {};
      const head = `${String(group)}\t${String(index)}`;
      const state = entry.state ?? "present";
      if (state !== "present") {
        const reason = state === "unreadable" ? (entry.reason ?? "permission") : "";
        lines.push(`${head}\t${state}\t\t\t\t\t\t\t\t\t\t${reason}`);
        continue;
      }
      const isDir = entry.isDir ?? kind === "dir";
      const fields = [
        head,
        "present",
        isDir ? "dir" : "file",
        isDir ? "" : String(entry.size ?? 4096),
        String(epochOf(entry.modifiedAt, now)),
      ];
      if (looksLikeDatabase(rel)) {
        fields.push(
          sidecarFields(entry.sidecars?.wal, now),
          sidecarFields(entry.sidecars?.shm, now),
          sidecarFields(entry.sidecars?.journal, now),
        );
      } else {
        fields.push("\t", "\t", "\t");
      }
      fields.push("");
      lines.push(fields.join("\t"));
    }
    group += 1;
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** 仿 AUDIT_SCRIPT：白名单里的、代码里的、链接、文件都不报；够大的回 finding（按封顶夹住）；量不到回 unreadable。 */
function auditOutput(
  groups: readonly string[],
  threshold: number,
  cap: number,
  whitelist: readonly string[],
  worldOf: WorldOf,
): string {
  const lines: string[] = [];
  let group = 0;
  for (let cursor = 0; cursor + 1 < groups.length; cursor += 2) {
    const projectId = groups[cursor] ?? "";
    const names = (groups[cursor + 1] ?? "").split(LIST_SEPARATOR);
    const world = worldOf(projectId);
    if (world?.current === false) {
      lines.push(`${String(group)}\tnocurrent`);
    } else {
      for (const top of world?.top ?? []) {
        if (top.symlink === true || top.file === true) continue;
        if (names.includes(top.name) || whitelist.includes(top.name)) continue;
        if (top.unreadable === true) {
          lines.push(`${String(group)}\tunreadable\t${top.name}`);
          continue;
        }
        const bytes = Math.min(top.sizeBytes ?? 0, cap);
        if (bytes >= threshold)
          lines.push(`${String(group)}\tfinding\t${top.name}\t${String(bytes)}`);
      }
    }
    group += 1;
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

export function createFakeDataServer(options: FakeDataOptions): FakeDataServer {
  const { base } = options;
  const now = options.now ?? ((): Date => new Date());
  const timers = options.timers ?? createRealTimers();
  const script: FakeDataEntry[] = [...(options.script ?? [])];
  const calls: FakeDataCall[] = [];
  const hosts = new Map<string, Map<string, FakeDataLocation>>();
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
  const locationOf = (host: string, projectId: string): FakeDataLocation => {
    let byProject = hosts.get(host);
    if (byProject === undefined) {
      byProject = new Map();
      hosts.set(host, byProject);
    }
    let location = byProject.get(projectId);
    if (location === undefined) {
      location = {};
      byProject.set(projectId, location);
    }
    return location;
  };

  /** 编排文件每次重读：读不出（不是合法的 JSON）当空的。 */
  async function fromFile(): Promise<FakeDataWorldFile> {
    if (options.worldFile === undefined) return {};
    try {
      return JSON.parse(await readFile(options.worldFile, "utf8")) as FakeDataWorldFile;
    } catch {
      return {};
    }
  }
  async function pick(
    target: Connection,
    name: "measure" | "audit",
    file: FakeDataEntry[],
  ): Promise<FakeDataEntry | undefined> {
    const candidates = [
      ...file.map((entry) => ({ entry, key: `file:${JSON.stringify(entry)}` as unknown })),
      ...script.map((entry) => ({ entry, key: entry as unknown })),
    ];
    const hit = candidates.find(({ entry, key }) => {
      if (entry.script !== undefined && entry.script !== name) return false;
      if (entry.host !== undefined && entry.host !== target.host) return false;
      if (entry.times !== undefined && (used.get(key) ?? 0) >= entry.times) return false;
      used.set(key, (used.get(key) ?? 0) + 1);
      return true;
    });
    return hit?.entry;
  }
  /** 这个落点的样子：内存里的，并上编排文件里的（路径逐条并、顶层整段换）。 */
  const worldOf =
    (target: Connection, file: FakeDataWorldFile): WorldOf =>
    (projectId): FakeDataLocation | undefined => {
      const mine = hosts.get(target.host)?.get(projectId);
      const theirs = file.hosts?.[target.host]?.[projectId];
      if (mine === undefined && theirs === undefined) return undefined;
      const paths = { ...mine?.paths, ...theirs?.paths };
      const top = theirs?.top ?? mine?.top;
      const current = theirs?.current ?? mine?.current;
      return {
        paths,
        ...(top === undefined ? {} : { top }),
        ...(current === undefined ? {} : { current }),
      };
    };

  return {
    calls,
    script,
    location: locationOf,
    releaseHanging(): number {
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
        calls.push({ host: target.host, script: name, args: [...args], at: now() });
        if (runOptions.signal?.aborted) throw failure("aborted", "", null, command);
        const file = await fromFile();
        const entry = await pick(target, name, file.script ?? []);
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
          // 挂到 timeoutMs 到、按超时拒绝（用注入的定时器计时，测试拨表就收）；中途被中止就按中止拒绝。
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
        // 停在闸后面，releaseHanging() 才接着走（走的是 ok 的路）。
        if (outcome === "hang") await hold(runOptions.signal, command);
        if (outcome === "fail")
          throw failure("remote_failed", entry?.stderr ?? FAKE_STDERR.fail, 1, command);
        // stdout 给了就原样回：验「读不懂的输出」「响应里不出现原文」。
        if (entry?.stdout !== undefined) return { stdout: entry.stdout, stderr: "", exitCode: 0 };
        const world = worldOf(target, file);
        if (name === "measure")
          return { stdout: measureOutput(args, world, now()), stderr: "", exitCode: 0 };
        return {
          stdout: auditOutput(
            args.slice(4),
            Number(args[1]),
            Number(args[2]),
            (args[3] ?? "").split(LIST_SEPARATOR),
            world,
          ),
          stderr: "",
          exitCode: 0,
        };
      },
      upload: (target, localPath, remotePath, runOptions) =>
        base.upload(target, localPath, remotePath, runOptions),
      download: (target, remotePath, localPath, runOptions) =>
        base.download(target, remotePath, localPath, runOptions),
    },
  };
}
