/**
 * 执行器的接缝（设计 06a「执行器的接缝」，2026-11-30）：平台借它在一台服务器上跑命令。
 * 本模块和第二波（发布）都只认这个形状，不认 child_process。真实实现在 ssh-executor.ts，
 * 假的在 testing/fake-executor.ts；验证连接、验活、发布的七步共用这一个接口。
 */

/** 连接档案（规格 RL-13）：恰好三样，不带任何秘密。 */
export interface Connection {
  user: string;
  host: string;
  port: number;
}

export interface RunOptions {
  /** timeoutMs 内必定落定；超时起的进程要收掉，不留。 */
  timeoutMs: number;
  /** 给了就被中止时收掉进程、拒绝成 kind 是 aborted。 */
  signal?: AbortSignal | undefined;
  /** 请求号（路由来的）或这一轮的编号（定时器来的）：连同原始输出写日志。 */
  traceId?: string | undefined;
}

/** 原始输出：只进日志，不回接口（规格 RL-06）。 */
export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface Executor {
  /** 平台配好了连服务器要的东西没有（部署钥匙）。假执行器恒真。 */
  readonly configured: boolean;
  /**
   * 在一台服务器上跑一条命令。命令不改服务器上的什么，由调用方保证（验活用的是常量 true）。
   * 失败一律拒绝成 ExecutorError（kind 见 ExecutorKind），不带别的错误类型。
   */
  run(target: Connection, command: readonly string[], options: RunOptions): Promise<CommandResult>;
  /**
   * 把平台上的一个文件放到服务器上（设计 06b「执行器往下加的三样」第 1 样，2026-11-30 只增）。
   * 远端父目录由调用方先用 run 建好；传过去全不全由调用方核对（取码一步做散列）。
   * 失败一律拒绝成 ExecutorError，结局的分类和 run 同一张表。
   */
  upload(
    target: Connection,
    localPath: string,
    remotePath: string,
    options: RunOptions,
  ): Promise<void>;
  /**
   * 把服务器上的一个文件取回平台（设计 09「模块边界」的 download，2026-12-03 T-0089 只增）：导出的成品从交接目录
   * 回到平台的暂存。真实实现是同一条连接上的 `cat`，标准输出经管道落进本地文件（二进制安全，不整份进内存）；
   * 远端父目录由调用方建好，本地文件的父目录也由调用方先建好。失败一律拒绝成 ExecutorError，结局的分类同 run。
   */
  download(
    target: Connection,
    remotePath: string,
    localPath: string,
    options: RunOptions,
  ): Promise<void>;
}

/** 平台自己认出来的几种结局（不是 ssh 的原话）。 */
export type ExecutorKind =
  | "ok"
  | "unreachable"
  | "auth_rejected"
  | "host_unknown"
  | "host_key_mismatch"
  | "timed_out"
  | "aborted"
  | "remote_failed"
  | "unavailable";

export type ExecutorFailure = Exclude<ExecutorKind, "ok">;

export class ExecutorError extends Error {
  readonly kind: ExecutorFailure;
  /** 没能起进程、或者被超时结束的，是 null。 */
  readonly exitCode: number | null;
  /** 原始报错：只进日志（规格 RL-06）。 */
  readonly stderr: string;
  /** 远端要跑的那条命令（参数数组），不含 ssh 自己的参数：钥匙文件的位置不在里面。 */
  readonly command: readonly string[];
  /** 细节（比如起不来时点名可执行文件）。只进日志。 */
  readonly detail: string | undefined;

  constructor(input: {
    kind: ExecutorFailure;
    exitCode: number | null;
    stderr: string;
    command: readonly string[];
    /** 一句细节，接在 message 后面：起不来时点名 ssh 可执行文件（规格 RL-20 的 unavailable 一行）。 */
    detail?: string | undefined;
    cause?: unknown;
  }) {
    super(
      `执行器没有跑成这条命令：${input.kind}${input.detail === undefined ? "" : `（${input.detail}）`}`,
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = "ExecutorError";
    this.kind = input.kind;
    this.exitCode = input.exitCode;
    this.stderr = input.stderr;
    this.command = input.command;
    this.detail = input.detail;
  }
}

/** 认不过钥匙的几种说法（OpenSSH 的英文固定串，不随系统语言变）。 */
const AUTH_REJECTED_MARKS = [
  "Permission denied",
  "No more authentication methods",
  "Load key",
  "UNPROTECTED PRIVATE KEY",
];

/**
 * 怎么认出是哪一种不通（设计 06a 的表）。ssh 自己出错一律退出码 255，只能从标准错误认；
 * 自上往下，第一条对上的算数。纯函数。
 */
export function classifyFailure(
  exitCode: number | null,
  stderr: string,
  timedOut: boolean,
): ExecutorKind {
  if (timedOut) return "timed_out";
  if (exitCode === 0) return "ok";
  // 没能起进程（找不到 ssh 可执行文件）。
  if (exitCode === null) return "unavailable";
  if (exitCode !== 255) return "remote_failed";
  if (stderr.includes("Could not resolve hostname")) return "host_unknown";
  if (stderr.includes("Host key verification failed")) return "host_key_mismatch";
  if (AUTH_REJECTED_MARKS.some((mark) => stderr.includes(mark))) return "auth_rejected";
  // 连不上的各种措辞，和都对不上的其余情形。
  return "unreachable";
}

/** 回给人的一句（`reason`）：平台写的人话，不带原始报错、不带路径（规格 RL-06、RL-20）。 */
export function reasonFor(kind: ExecutorFailure, timeoutMs: number): string {
  switch (kind) {
    case "timed_out":
      return `${timeoutMs / 1000} 秒内没有回应`;
    case "host_unknown":
      return "解析不出这台服务器的主机名，检查连接档案里的主机";
    case "host_key_mismatch":
      return "这台服务器的主机身份和平台记录的对不上：机器可能重装过，也可能有人在中间。确认无误后删掉平台记录里它的那一行再试";
    case "auth_rejected":
      return "平台认不过钥匙，登录不上这台服务器";
    case "unreachable":
      return "连不上这台服务器";
    case "remote_failed":
      return "命令在这台服务器上没有跑成";
    case "unavailable":
      return "平台现在用不了连服务器的工具";
    case "aborted":
      return "已经中止";
  }
}

/** 不必加引号的参数：这些字符在 POSIX shell 里没有特殊含义。空串不在此列。 */
const SAFE_ARGUMENT = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * 一个参数按远端 POSIX shell 的规则加引号。ssh 会把主机名之后的参数用空格连起来交给远端的 shell，
 * 不加引号的话带空格的参数到那边就散了。纯函数。
 */
export function quoteForRemoteShell(arg: string): string {
  if (SAFE_ARGUMENT.test(arg)) return arg;
  // 单引号里什么都没有特殊含义；参数里的单引号用 '"'"' 拼回去。
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

/** 参数数组拼成交给远端 shell 的那一条命令：每个参数先加引号，再用空格连起来。 */
export function joinRemoteCommand(command: readonly string[]): string {
  return command.map(quoteForRemoteShell).join(" ");
}
