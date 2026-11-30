import type { Connection } from "@nexus/servers";
import type { ScriptName } from "../remote.ts";
import type { FakeFiles } from "./fake-files.ts";

/**
 * 假服务器的形状（2026-12-01 审查 D-02 之后从 fake-server.ts 拆出来，只为每个文件不超 400 行：那个文件正好 400 行，
 * 而编排要加一种结局）。只有类型：fake-server.ts（执行器、编排）和 fake-effects.ts（每支脚本在线上做什么）共用，
 * 两个文件互不引用对方。出口上仍从 fake-server.ts 转出去。
 */

/**
 * 一条命令可以编排的结局。timeout 是一直挂到 timeoutMs 到、按超时拒绝（验每一步的时限）；
 * hang 是停在闸后面，releaseHanging() 才照 ok 接着跑（验「发到一半时线上是什么样」）。
 * failAfter 是真执行了之后回失败（审查 D-02 之后加，2026-12-01）：线上状态照脚本改、落真目录的也照做，回执却是退出码 1——
 * 服务器做完改名之后连接才断的那一种。原先只有 fail（不执行就回失败），演不出「切换命令的回执丢了而服务器其实已经切了」。
 */
export type FakeOutcome = "ok" | "fail" | "failAfter" | "timeout" | "hang" | "unreachable";

/**
 * 一条命令可以编排的结局。step 是哪一步的脚本；commandIncludes 再按参数里的命令细分的（列出迁移、执行迁移共用一支）。
 * times 认「用过几次」：内存里直接给的那份（script 选项）按条目认，编排文件里的按内容认——文件每读一次都是新对象，
 * 按对象认永远落不到同一条上（审查 D-11，2026-12-01 修）。
 */
export interface FakeScriptEntry {
  host?: string;
  /** upload 是传文件那条（不是脚本常量，按真实现的命令认）。 */
  step: ScriptName | "upload";
  commandIncludes?: string;
  outcome: FakeOutcome;
  /** ok、fail、failAfter 时回的标准输出（不给按线上状态生成）。 */
  stdout?: string;
  /** fail、failAfter 时的标准错误原文（测试验它一个字不进接口）。 */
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

export type { Connection, FakeFiles };
