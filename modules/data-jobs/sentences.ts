import { ExecutorError, type ExecutorFailure } from "@nexus/servers";
import type { FailureCause, JobKind } from "./schema.ts";

/**
 * 原因那句人话、工程回应到 cause 的归族、各步失败的翻法（设计 09「事件」「派工那一跳」，2026-12-03 T-0089）。
 * 全是纯函数，单元测试表驱动，不碰数据库。
 *
 * 句子都是平台写的（规格 DJ-51）：不带工程的原文、不带服务器上的路径、不带暂存里的路径——工程的原文连同工单编号
 * 只进日志（call.ts）。cause 的六个值照规格事件表；裁决 4：连不上服务器、连不上工程、没有发成过的实例、传不过去取不回来
 * 都归 unreachable，句子说清是哪一种。
 */

/** 导入、导出的中文名：句子和日志都用它。 */
export const KIND_LABEL: Record<JobKind, string> = { ingest: "导入", export: "导出" };

/** 一步失败了：sentence 是给原因用的那句人话，cause 是事件的归族。骨架拿它收场。 */
export class JobFailure extends Error {
  override readonly cause: FailureCause;
  readonly sentence: string;
  constructor(cause: FailureCause, sentence: string) {
    super(sentence);
    this.name = "JobFailure";
    this.cause = cause;
    this.sentence = sentence;
  }
}

/** 连不上那一族（同发布模块的六个）：连不上服务器、认不过钥匙、解析不出主机、主机身份不对、超时、平台工具用不了。 */
const UNREACHABLE_KINDS: ReadonlySet<string> = new Set<ExecutorFailure>([
  "unreachable",
  "auth_rejected",
  "host_unknown",
  "host_key_mismatch",
  "timed_out",
  "unavailable",
]);

export function isUnreachableFamily(kind: ExecutorFailure): boolean {
  return UNREACHABLE_KINDS.has(kind);
}

/**
 * 执行器的错进平台日志时的样子（2026-12-03 审查 D-09）：只留类别和退出码。命令带着交接目录的路径、标准错误里带着
 * 连接档案里的主机，都不进日志——规格 DJ-05、任务卡第 7 条说的「日志里不出现暂存根和交接目录的值」。
 */
export function executorErrorFacts(err: ExecutorError): {
  kind: ExecutorFailure;
  exitCode: number | null;
} {
  return { kind: err.kind, exitCode: err.exitCode };
}

/**
 * 平台自己出的错进日志时的样子（2026-12-04 审查复核新出的问题 2，口径同 D-09）：系统错误留 code、syscall，别的留类名；
 * 消息、路径、调用栈都不进日志——收口时改名没成、平台的文件系统出错时，原始错误里是暂存盘上的位置（任务卡第 7 条）。
 */
export function errorFacts(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return {};
  const { code, syscall } = err as { code?: unknown; syscall?: unknown };
  return {
    name: err.name,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(typeof syscall === "string" ? { syscall } : {}),
  };
}

/** 一步的中文名（句子里用）。 */
export type StepName = "mkdir" | "upload" | "request" | "stat" | "download";
const STEP_LABEL: Record<StepName, string> = {
  mkdir: "在服务器上建交接目录",
  upload: "把文件传到服务器",
  request: "把请求体传到服务器",
  stat: "看工程写出的成品",
  download: "把成品从服务器取回",
};

/**
 * 调工程那一步之外，一步失败了的原因和归族（裁决 4）：超时说这一步的上限、连不上那一族一句「连不上工程所在的服务器」、
 * 其余说这一步没有成。全是 unreachable——平台没能和工程完成这次交接。
 */
export function stepFailure(step: StepName, err: unknown, timeoutMs: number): JobFailure {
  const label = STEP_LABEL[step];
  if (err instanceof ExecutorError) {
    if (err.kind === "timed_out") {
      return new JobFailure(
        "unreachable",
        `${label}超过了 ${Math.round(timeoutMs / 1_000)} 秒的时限`,
      );
    }
    if (err.kind === "unavailable")
      return new JobFailure("unreachable", "平台现在用不了连服务器的工具");
    if (isUnreachableFamily(err.kind))
      return new JobFailure("unreachable", "连不上工程所在的服务器");
  }
  return new JobFailure("unreachable", `${label}没有成`);
}

/** 调工程那一步的结果怎么读（规格 DJ-70、DJ-51）。 */
export interface CallVerdict {
  /** 工程回的状态码；没带回是 undefined。 */
  status: number | undefined;
  /** 回应的正文开头（至多 4 KiB），只进日志。 */
  body: string;
  /** 失败时的人话和归族；成功是 undefined。 */
  failure: JobFailure | undefined;
}

/** 正文只留前 4 KiB（规格「平台只读前 4 KiB」）。 */
export const BODY_KEEP_BYTES = 4096;

const SCRIPT_EXIT = { ok: 0, connect: 3, toolTimeout: 4, noTool: 5 } as const;

/** 执行器的命令带回的输出：最后一行是状态码，其余是正文（同探健康的读法）。 */
function parseCallOutput(stdout: string): { status: number | undefined; body: string } {
  const lines = stdout.split("\n");
  // 脚本的输出以换行收尾：先摘掉末尾的空行，最后一行才是状态码。
  while (lines.length > 1 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  const last = lines.pop()?.trim() ?? "";
  const body = lines.join("\n").slice(0, BODY_KEEP_BYTES);
  if (!/^\d{3}$/.test(last)) return { status: undefined, body };
  return { status: Number(last), body };
}

/**
 * 一条工单的 ⑤ 怎么判（设计 09「⑤ 的结果怎么读」）：
 * - 执行器拒绝成 timed_out 是超时；remote_failed 且退出 4 也是超时（工具自己的时限）。
 * - 连不上那一族、或脚本退出 3、5 是 unreachable：连不上工程的数据接口 / 这台服务器上没有发请求的工具。
 * - 退出 0 才读最后一行的状态码：200 成功，404 没接入（not_connected），000 没回应（unreachable），别的 bad_response。
 * 纯函数；分钟数从 tuning 来（测试拨小了，句子里的数也跟着变）。
 */
export function verdictOfCall(
  err: unknown,
  stdout: string | undefined,
  kind: JobKind,
  timeoutMs: number,
): CallVerdict {
  const label = KIND_LABEL[kind];
  if (err instanceof ExecutorError) {
    if (err.kind === "timed_out") {
      return {
        status: undefined,
        body: err.stderr,
        failure: new JobFailure(
          "timeout",
          `工程的${label}接口 ${Math.round(timeoutMs / 60_000)} 分钟内没有回应`,
        ),
      };
    }
    if (err.kind === "remote_failed") {
      if (err.exitCode === SCRIPT_EXIT.toolTimeout) {
        return {
          status: undefined,
          body: err.stderr,
          failure: new JobFailure(
            "timeout",
            `工程的${label}接口在服务器上等到了工具自己的时限，还没有回应`,
          ),
        };
      }
      if (err.exitCode === SCRIPT_EXIT.connect) {
        return {
          status: undefined,
          body: err.stderr,
          failure: new JobFailure("unreachable", "连不上工程的数据接口"),
        };
      }
      if (err.exitCode === SCRIPT_EXIT.noTool) {
        return {
          status: undefined,
          body: err.stderr,
          failure: new JobFailure(
            "unreachable",
            "这台服务器上没有能发请求的工具（curl、wget、bash 的 /dev/tcp 都没有）",
          ),
        };
      }
    }
    if (err.kind === "unavailable") {
      return {
        status: undefined,
        body: err.stderr,
        failure: new JobFailure("unreachable", "平台现在用不了连服务器的工具"),
      };
    }
    return {
      status: undefined,
      body: err.stderr,
      failure: new JobFailure("unreachable", "连不上工程所在的服务器"),
    };
  }
  const parsed = parseCallOutput(stdout ?? "");
  if (parsed.status === undefined) {
    return {
      ...parsed,
      failure: new JobFailure("bad_response", `工程的${label}接口没有带回状态码`),
    };
  }
  if (parsed.status === 200) return { ...parsed, failure: undefined };
  if (parsed.status === 404) {
    return { ...parsed, failure: new JobFailure("not_connected", `工程没有接${label}接口`) };
  }
  if (parsed.status === 0) {
    return { ...parsed, failure: new JobFailure("unreachable", "工程的数据接口没有回应") };
  }
  return {
    ...parsed,
    failure: new JobFailure(
      "bad_response",
      `工程的${label}接口回应了 HTTP ${String(parsed.status)}`,
    ),
  };
}

/** 导出回 200 但交接路径上没有非空文件（规格 DJ-50、DJ-51）。 */
export const NO_ARTIFACT_SENTENCE = "工程说做完了，但没有写出成品";

/** 工单的步骤里出了没有专门一句的错（平台的数据库、文件系统）：原因不说成是服务器上的哪一步，原文连同工单编号进日志。 */
export const PLATFORM_STEP_SENTENCE = "平台处理这条工单时自己的一步没有成，请重试";

/** 领单之后发布绑定变了、工程的数据接口不在领单时记下的那台服务器上（2026-12-03 审查 D-07）：按不可达失败，重试会重新领单。 */
export const TARGET_MOVED_SENTENCE =
  "工程的数据接口此刻不在领到这台工单时记下的服务器上了（发布绑定在派出后变了），请重试";

/** 收件收不全（规格 DJ-11）。 */
export const shortReadSentence = (received: number, declared: number): string =>
  `文件没收完：收到 ${String(received)} 字节，申报 ${String(declared)} 字节`;

/** 写盘出错（盘满）同收不全，原因说盘（设计 09「收件」第 6 步）。 */
export const DISK_WRITE_SENTENCE = "写暂存盘没有成：磁盘可能满了，或者目录写不进";
/** 文件名在这台平台的暂存盘上存不下（文件系统认的是字节，净化已按 255 个 UTF-8 字节截断，还是存不下就是平台自己的限制）。 */
export const NAME_UNUSABLE_SENTENCE =
  "这个文件名在平台的暂存盘上存不下，请换个短一点、只用字母数字的名字重新上传";
/** 分片收口时改名没成：会话留着，接上去的字节都在（2026-12-03 审查 D-06，不再回 500）。 */
export const FINISH_MOVE_FAILED_SENTENCE =
  "收口没有成：这个文件名在平台的暂存盘上存不下。会话还在，可以放弃后换个文件名重新上传";

/** 写暂存盘没成的原因句（纯函数）：名字太长说实话；其余是设计 09「收件」第 6 步的那一句（磁盘、目录）。 */
export function diskWriteSentence(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENAMETOOLONG" ? NAME_UNUSABLE_SENTENCE : DISK_WRITE_SENTENCE;
}

/** 启动对账的两句（规格 DJ-56）。 */
export const REBOOT_REQUEUE_SENTENCE = "平台重启，重新排队";
export const REBOOT_RECEIVING_SENTENCE = "平台重启时没收完";

/** 领单时没有可达的数据接口的几句（设计 09「工单派给哪台」）；都是 unreachable，不碰执行器。 */
export const NO_TARGET_SENTENCES = {
  noKey: "平台没有配部署钥匙，连不上工程所在的服务器",
  neverDeployed: "工程还没有发成过，没有可达的数据接口",
  noConnection: "工程所在的服务器没有配连接档案",
  serverGone: "工程所在的服务器已经不在了",
  noAppRoot: "工程所在的服务器没有配应用根目录",
  noPort: "工程发成那一版的部署声明里没有可用的端口",
} as const;
export type NoTargetReason = keyof typeof NO_TARGET_SENTENCES;

/** 取消被拒的两句（规格 DJ-37、DJ-38）。 */
export const CANCEL_SENTENCES = {
  running: "工程正在处理，等它收场",
  settled: "这条工单已经收场了，不能再取消",
} as const;

/** 重试被拒的两句（规格 DJ-39）。 */
export const RETRY_SENTENCES = {
  notRetryable: "只有失败或已取消的工单能重试",
  stagingGone: "导入的文件已经被清理，请重新上传",
} as const;

/** 收件被取消、收口对不上时给上传方的话。 */
export const CANCELED_WHILE_RECEIVING = "这条工单在收件途中被取消了，收下的字节没有入队";
export const finishMismatchSentence = (onDisk: number, declared: number): string =>
  `收口的尺寸对不上：盘上 ${String(onDisk)} 字节，申报 ${String(declared)} 字节`;
export const FINISH_EMPTY_SENTENCE = "会话里没有数据，不能收口";
export const FINISH_NO_FILE_SENTENCE = "会话的数据文件不在了，不能收口";
export const OFFSET_MISMATCH_SENTENCE = (onDisk: number): string =>
  `盘上已经有 ${String(onDisk)} 字节，和这一片的起点不等；回探后续传`;
export const CHUNK_TOO_LARGE_SENTENCE = (max: number): string =>
  `这一片超过了 ${String(max)} 字节的上限，一个字节都没有落盘`;
export const CHUNK_BROKEN_SENTENCE = "这一片读到一半流断了，落下的字节数照实记着";
export const NOT_READY_SENTENCE = "只有已完成的导出才有文件可取";
export const ARTIFACT_GONE_SENTENCE = "导出的文件过了取走期限，已被清理，请重新导出";
export const RANGE_SENTENCE = "要求的范围超出了文件的大小";
export const PROJECT_NOT_REGISTERED = "工程没登记";
export const JOB_NOT_FOUND = "没有这个数据工单或工程";
export const SESSION_NOT_FOUND = "会话不存在";
export const PARAMS_TOO_LARGE = (max: number): string => `业务参数超过了 ${String(max)} 字节的上限`;
