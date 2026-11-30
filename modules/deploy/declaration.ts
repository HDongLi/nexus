import { GitError, type GitRunner } from "@nexus/projects";
import { z } from "zod";

/**
 * 部署声明（规格 RL-26；设计 06b「部署声明」，2026-11-30）：工程对自己的发布的说明，住在仓库根目录的
 * `nexus.deploy.json`，随提交走。发布模块从**要发的那个提交**里读它，不从别处读——回退到旧提交时就按旧提交的说明跑。
 *
 * 带命名空间的前缀是为了不和工程自己的发布配置撞名；JSON 是因为校验只要仓里已有的 zod，不引第二个解析器。
 * 严格对象，多一个键就不合形。「文件在不在」由 git 的成败分开认，校验本身是纯函数（单元测试表驱动）。
 * 这个文件也是本模块唯一读工程裸仓的地方（只读）：声明、一个提交的三样。
 */

/** 声明的文件名（模块常量）。 */
export const DECLARATION_FILE = "nexus.deploy.json";
/** 一条命令（start、build、list、apply）的长度上限：按码点数（没有实测依据，设计 06b）。 */
export const COMMAND_MAX = 2000;
/** 路径类字段（healthPath、migrations.dir）的长度上限。 */
export const PATH_MAX = 512;
/** healthPath 不给时的缺省（规格 RL-26）。 */
export const DEFAULT_HEALTH_PATH = "/api/health";
/** 默认分支的名字：预检、探测、自动发布、回退读最新提交都认它（规格只说「默认分支」；新版只有 main）。 */
export const DEFAULT_BRANCH = "main";

/** 控制字符和两个行分隔符（U+2028、U+2029）：命令必须是单行。 */
const CONTROL = /\p{Cc}|\u{2028}|\u{2029}/u;
const WHITESPACE = /\s/u;

const COMMAND_RULE = "1 到 2000 个字符的单行命令，不含控制字符";
const COMMAND_BLANK_RULE = "去掉首尾空白后不能是空的";
const command = z
  .string()
  .min(1)
  .max(COMMAND_MAX)
  .refine((value: string) => !CONTROL.test(value), COMMAND_RULE)
  // 只写空白的命令原先收得下（审查 06b 的观察，2026-12-01）：服务单元的 ExecStart 就是空的，发布败在重启那一步，
  // 原因句里看不出是声明写错；构建、迁移的命令只写空白也一样——跑了什么都没做却算通过。四样命令共用这一条。
  .refine((value: string) => value.trim() !== "", COMMAND_BLANK_RULE);
const port = z.number().int().min(1).max(65535);
const HEALTH_PATH_RULE = "以 / 开头，只许可见的 ASCII，不含空白和 #，至多 512 个字符";
const healthPath = z
  .string()
  .min(1)
  .max(PATH_MAX)
  .refine((value: string) => {
    // 可见的 ASCII：0x21 到 0x7E，空格（0x20）不在其列。
    return value.startsWith("/") && /^[\x21-\x7e]+$/.test(value) && !value.includes("#");
  }, HEALTH_PATH_RULE);
const DIR_RULE =
  "迁移目录是仓库里的相对路径：不以 / 开头，不含 . 或 .. 段，不含空白和控制字符，至多 512 个字符";
/** 去掉末尾的斜杠再判（`migrations/` 和 `migrations` 是同一个目录）。 */
const dir = z
  .string()
  .min(1)
  .max(PATH_MAX)
  .refine((value: string) => {
    const trimmed = value.replace(/\/+$/, "");
    return (
      trimmed !== "" &&
      !WHITESPACE.test(trimmed) &&
      !CONTROL.test(trimmed) &&
      trimmed.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
    );
  }, DIR_RULE)
  .transform((value: string) => value.replace(/\/+$/, ""));

/**
 * 声明的形状。migrations 三样成组：要么都有，要么没有这个键（strictObject 要求三样都在）。
 * dir 只给平台用 git 读它（算预检里的迁移预告）；服务器上跑的只有 list 和 apply（裁决第 4 题）。
 */
export const declarationSchema = z.strictObject({
  start: command,
  port,
  /** 不给就是 /api/health（规格 RL-26）。 */
  healthPath: healthPath.default(DEFAULT_HEALTH_PATH),
  build: command.optional(),
  migrations: z.strictObject({ dir, list: command, apply: command }).optional(),
});

export type Declaration = z.output<typeof declarationSchema>;
export type ValidDeclaration = { ok: true; value: Declaration } | { ok: false };

/** 校验一份声明的原文。不是合法的 JSON、不是对象、有表外的键、哪一项不合式，都是 ok 假（纯函数）。 */
export function validateDeclaration(text: string): ValidDeclaration {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  const parsed = declarationSchema.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}

export type ReadDeclaration =
  | { ok: true; value: Declaration }
  | { ok: false; reason: "declaration_missing" | "declaration_invalid" };

/**
 * 从裸仓读一个提交里的声明。`git show` 因路径不存在报错是「缺失」；其余（裸仓读不出、超时、提交号不对）
 * 按「不合形」——发不成的原因写日志，不回接口（规格 RL-06）。只读，不改裸仓（规格 RL-54）。
 */
export async function readDeclaration(
  git: GitRunner,
  repoPath: string,
  commitId: string,
  onError?: ((err: unknown) => void) | undefined,
): Promise<ReadDeclaration> {
  let text: string;
  try {
    const output = await git.run([
      "--git-dir",
      repoPath,
      "show",
      `${commitId}:${DECLARATION_FILE}`,
    ]);
    text = output.stdout;
  } catch (err) {
    // git 的报错是英文固定串，不随系统语言变；路径不存在它说 does not exist。
    if (err instanceof GitError && /does not exist/i.test(err.stderr)) {
      return { ok: false, reason: "declaration_missing" };
    }
    onError?.(err);
    return { ok: false, reason: "declaration_invalid" };
  }
  const valid = validateDeclaration(text);
  return valid.ok ? { ok: true, value: valid.value } : { ok: false, reason: "declaration_invalid" };
}

/** 一个提交的三样：编号、标题、提交时间（带时区的 ISO 8601）。 */
export interface CommitInfo {
  commit: string;
  subject: string;
  committedAt: string;
}

/** 提交号：git 的四十位小写十六进制。 */
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/**
 * 读一个提交（或分支）的三样：`git --git-dir <裸仓> log -1 --format=%H%n%cI%n%s <引用>`，只读。
 * 工程模块的 readHead 不出口（设计 06b「发起与七步」第 1 步），这一条命令本模块自己写。
 * 读不出（引用不在、输出不合式）就抛：调用方决定怎么翻话。
 */
export async function readCommit(
  git: GitRunner,
  repoPath: string,
  ref: string,
): Promise<CommitInfo> {
  const { stdout } = await git.run([
    "--git-dir",
    repoPath,
    "log",
    "-1",
    "--format=%H%n%cI%n%s",
    ref,
  ]);
  const lines = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  const [commitId, rawTime, ...subject] = lines;
  const committedAt = new Date(rawTime ?? "");
  if (
    commitId === undefined ||
    !COMMIT_PATTERN.test(commitId) ||
    Number.isNaN(committedAt.getTime())
  ) {
    throw new Error(`提交读不出来：git log 的前两行是 ${JSON.stringify(lines.slice(0, 2))}`);
  }
  return { commit: commitId, committedAt: committedAt.toISOString(), subject: subject.join("\n") };
}
