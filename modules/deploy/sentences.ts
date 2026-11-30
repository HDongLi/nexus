import { ExecutorError, type ExecutorFailure } from "@nexus/servers";
import { STEPS, type StepName } from "./events.ts";
import { LIMITS } from "./schemas.ts";

/**
 * 七步的骨架里纯函数的那一半（规格 RL-39、RL-42、RL-44、RL-45、RL-49、RL-50；设计 06b「发起与七步」）。
 * 步骤表、中文名、执行器结局的归族、原因那几句人话、两支命令输出的读法。单元测试表驱动，不碰数据库。
 *
 * 日志行和原因都是平台写的句子：命令的原始输出、服务器上的路径一个字不进（规格 RL-49）——
 * 旧系统把标准错误的末尾截 200 字写进步骤日志给页面，带出了远端路径。
 */

/** 一步的中文名：日志行、失败的原因都用它。 */
export const STEP_LABEL: Record<StepName, string> = {
  fetch: "取码",
  build: "构建",
  migrate: "迁移",
  switch: "切换",
  restart: "重启",
  health: "健康检查",
  cleanup: "收尾",
};

/**
 * 这一步失败了，sentence 是给原因用的那一句人话（规格 RL-49：平台写的句子，不带原始输出和路径）。
 * 每一步的函数碰到自己认得的情形就抛它；骨架拿它的句子写进这一步的留痕，再拼进整条发布的原因。
 */
export class StepFailure extends Error {
  readonly sentence: string;
  constructor(sentence: string) {
    super(sentence);
    this.name = "StepFailure";
    this.sentence = sentence;
  }
}

/** 步骤表是不是恰好那七步、那个次序：状态机的函数表、发布记录的 steps 都按它核对，表外的次序一律拒绝。 */
export function isStepOrder(names: readonly string[]): boolean {
  return names.length === STEPS.length && names.every((name, index) => name === STEPS[index]);
}

/** 连不上那一族（设计 06b「预检」第 6 行的六个）：预检、七步、对账都按它认「连不上这台服务器」。 */
const UNREACHABLE_KINDS: ReadonlySet<string> = new Set<ExecutorFailure>([
  "unreachable",
  "auth_rejected",
  "host_unknown",
  "host_key_mismatch",
  "timed_out",
  "unavailable",
]);

/** 这个结局算不算「连不上」。超时也算：一条 true 都 10 秒没回应，和连不上是一回事。 */
export function isUnreachableFamily(kind: ExecutorFailure): boolean {
  return UNREACHABLE_KINDS.has(kind);
}

/** 没有 linger（或干脆不是 systemd 在管）时用户级的服务起不来：按这一句说，不回 systemctl 的原话。 */
export const LINGER_REASON =
  "这台服务器上运行平台用的那个账号没有常驻会话（linger），用户级的服务起不来";
const BUS_FAILURE_MARKS = [
  "connect to bus",
  "No medium found",
  "not been booted with systemd",
  "Transport endpoint",
];

/** systemctl 的几句固定话里点得出是总线连不上。只进判定，不回接口。 */
export function isBusFailure(stderr: string): boolean {
  return BUS_FAILURE_MARKS.some((mark) => stderr.includes(mark));
}

/** 最重的话（规格 RL-45）：没能切回上一版。 */
export const HEAVY_REASON = "线上可能不可用，需要人上机";

/** 切换之前和切换这一步失败：线上没动。sentence 空串时只有前半句（切换那一步：改名要么成要么不成，没有别的可说）。 */
export function beforeSwitchReason(step: StepName, sentence: string): string {
  const head = `${STEP_LABEL[step]}没有成，线上没动`;
  return sentence === "" ? head : `${head}：${sentence}`;
}

/** 连不上那一族在各步里都是这一句（设计 06b「七步」取码一行）。 */
export const UNREACHABLE_SENTENCE = "连不上这台服务器";

/** 一步里出了执行器之外、或命令没跑成又没有专门一句的错：这一句兜底。 */
export function genericSentence(step: StepName): string {
  return `${STEP_LABEL[step]}没有跑成`;
}

/**
 * 一步失败了，原因里用的那一句人话（规格 RL-49）：这一步自己翻好的句子照用；执行器的结局按类翻——
 * 被中止而平台没有在关停就是超了总时限（调用方先判过 stopping）、超时说这一步的上限、连不上那一族一句、其余兜底。
 * 纯函数；时限的秒数从 tuning 来（测试拨小了，句子里的数也跟着变）。
 */
export function failureSentence(
  step: StepName,
  err: unknown,
  tuning: { totalMs: number; stepTimeoutMs: Record<StepName, number> },
): string {
  if (err instanceof StepFailure) return err.sentence;
  if (err instanceof ExecutorError) {
    if (err.kind === "aborted") return `超过了 ${Math.round(tuning.totalMs / 60_000)} 分钟的总时限`;
    if (err.kind === "timed_out") {
      const seconds = Math.round(tuning.stepTimeoutMs[step] / 1_000);
      switch (step) {
        case "fetch":
          return `取码超过了 ${seconds} 秒的时限`;
        case "health":
          return `健康检查 ${seconds} 秒内没有回 200`;
        case "cleanup":
          return `收尾超过了 ${seconds} 秒的时限`;
        default:
          return `${STEP_LABEL[step]}超过了时限`;
      }
    }
    if (isUnreachableFamily(err.kind)) return UNREACHABLE_SENTENCE;
  }
  return genericSentence(step);
}

/** 切换之后失败、没切回：第一次发布，或者回退也没成。 */
export function notSwitchedBackReason(step: StepName): string {
  return `${STEP_LABEL[step]}没有成，而且没能切回上一版：${HEAVY_REASON}`;
}

/** 自动回退成了：线上是上一版。 */
export function switchedBackReason(step: StepName, previousCommit: string): string {
  return `${STEP_LABEL[step]}没有成，已切回上一版（${previousCommit.slice(0, 7)}），线上是上一版`;
}

/**
 * 切换命令没有带回退出码 0、回读「当前」也问不出来（审查 D-02 之后加，2026-12-01）：线上是哪一版没有确认，
 * 按最重的话说。sentence 是为什么没确认的那一句（unreadableCurrentSentence），放进括号里；没有就不带括号。
 * 切换那一步自己为什么失败（超时、回非零）记在那一步的留痕上，这里不重复。
 */
export function switchUnconfirmedReason(sentence: string): string {
  return sentence === ""
    ? `切换的结果没有确认：${HEAVY_REASON}`
    : `切换的结果没有确认（${sentence}）：${HEAVY_REASON}`;
}

/**
 * 回读「当前」没读成时，原因里用的那一句：连不上那一族（含 10 秒没回应）照旧一句；其余（被平台收掉、别的错）
 * 说「回读没有成」——不借用 failureSentence 的「切换超过了时限」，那是切换这一步的时限，不是这一条只读命令的。
 */
export function unreadableCurrentSentence(err: unknown): string {
  return err instanceof ExecutorError && isUnreachableFamily(err.kind)
    ? UNREACHABLE_SENTENCE
    : "回读「当前」没有成";
}

/** 启动对账的几句（规格 RL-52）。 */
export const INTERRUPT_NOT_SWITCHED = "平台重启时这次发布被打断了：线上还是上一版，请重新发起";
export const INTERRUPT_UNREACHABLE =
  "平台重启时这次发布被打断：连不上这台服务器，线上是哪一版没有确认";
export const INTERRUPT_RECOVERED =
  "平台重启时这次发布被打断了；对账时线上已是这一版、服务健康，记为成功";
// 「被打断了」和另外四句对齐（2026-11-30 集成测试实弹：只这一句少了个「了」）。
export const INTERRUPT_ROLLED_BACK = "平台重启时这次发布被打断了；这一版不健康，已切回上一版";
/** 第五个结局 rollback_failed（编排者同日加的）：已切换、不健康、回退也没成。 */
export const INTERRUPT_ROLLBACK_FAILED =
  "平台重启时这次发布被打断了；这一版不健康，而且没能切回上一版：线上可能不可用，需要人上机";

/** 名字里不许有的：控制字符（含制表符）。名字要原样写进步骤日志，别让一行名字里再藏换行。 */
const NAME_CONTROL = /\p{Cc}/u;

/**
 * 迁移那一步 list 的输出：一行一个名字。每行去掉首尾空白，空的跳过，至多 500 行、每行 1 到 200 个字符。
 * 列不出（行数超了、有哪一行超长、名字里带控制字符）回 undefined（规格 RL-42 的「输出不是一行一个名字」）。
 */
export function parseMigrationList(stdout: string): string[] | undefined {
  const names: string[] = [];
  for (const raw of stdout.split("\n")) {
    const name = raw.trim();
    if (name === "") continue;
    if (
      name.length > LIMITS.migrationNameMax ||
      names.length >= LIMITS.migrationListMax ||
      NAME_CONTROL.test(name)
    ) {
      return undefined;
    }
    names.push(name);
  }
  return names;
}

/** 「执行了哪几个迁移」那一行的上限：至多列这么多个名字，多了只说总数（500 个名字拼一行太长）。 */
export const MIGRATION_NOTE_MAX = 20;

/** 步骤日志里「执行了哪几个迁移」那一句。 */
export function migrationNote(names: readonly string[]): string {
  const shown = names.slice(0, MIGRATION_NOTE_MAX).join("、");
  return names.length > MIGRATION_NOTE_MAX
    ? `执行了 ${names.length} 个迁移：${shown} 等`
    : `执行了 ${names.length} 个迁移：${shown}`;
}

/** 健康检查那支命令的输出：`第几秒<TAB>版本`。读不出版本就是空串；整行读不出回 undefined。 */
export function parseHealthOutput(
  stdout: string,
): { seconds: number; version: string } | undefined {
  const line = stdout.trim().split("\n")[0] ?? "";
  const [seconds, version] = line.split("\t");
  if (seconds === undefined || !/^\d+$/.test(seconds)) return undefined;
  return { seconds: Number(seconds), version: version ?? "" };
}
