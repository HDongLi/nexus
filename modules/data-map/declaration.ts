import { GitError, type GitRunner } from "@nexus/projects";
import { z } from "zod";
import { dataPathSchema, LIMITS, type DataPath } from "./schemas.ts";

/**
 * 数据声明（规格 DM-10 到 DM-14；设计 13「数据声明」，2026-12-04 T-0097）：工程对自己有哪些数据的说明，
 * 住在仓库根目录的 `nexus.data.json`，和部署声明并列、随提交走。照发布模块读部署声明的做法：
 * 「文件在不在」由 git 的成败分开认，校验本身是纯函数（单元测试表驱动）。JSON、严格对象，校验只要仓里已有的 zod。
 *
 * 每个落点从**发成的那个提交**里读（规格 DM-12），不从默认分支的最新提交读——回退之后按回退那一版的声明看。
 * 只在后台读（两个定时轮和发成即量），读接口不跑 git（规格 DM-30）。
 */

/** 声明的文件名（模块常量）。 */
export const DATA_DECLARATION_FILE = "nexus.data.json";

/** 一份声明的形状：恰好一个键 paths，数组；一条都没有是合法的（工程说自己没有数据）。 */
const declarationSchema = z.strictObject({ paths: z.array(dataPathSchema) });

export type ValidDataDeclaration = { ok: true; value: DataPath[] } | { ok: false };

/**
 * 校验一份声明的原文。不是合法的 JSON、不是对象、有表外的键、哪一条不合形、条数超过上限，都是 ok 假（纯函数）。
 * 一份声明里任何一条不合形，整份是 invalid——不替工程猜哪条算数（规格 DM-11）。
 */
export function validateDataDeclaration(
  text: string,
  limits: { pathsMax: number } = { pathsMax: DEFAULT_PATHS_MAX },
): ValidDataDeclaration {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  const parsed = declarationSchema.safeParse(raw);
  if (!parsed.success || parsed.data.paths.length > limits.pathsMax) return { ok: false };
  return { ok: true, value: parsed.data.paths };
}

/** 一份声明至多多少条（设计 13：缺省 200，调参；条数不封顶的话一条远端命令的参数就没边了）。 */
export const DEFAULT_PATHS_MAX = 200;

/** 读声明的结局（规格 DM-13 的五种）：deployed 带 paths；其余四种由调用方按 source 取那句人话。 */
export type ReadDataDeclaration =
  | { source: "deployed"; paths: DataPath[] }
  | { source: "missing" | "invalid" | "unreadable" };

/**
 * 从裸仓的发成那个提交里读声明。`git show` 因路径不存在报错是「缺失」；其余的 git 失败和超时
 * （GitRunner 缺省 30 秒，P-22）是「读不出来」；读到了但不合形是「不合形」。git 的标准错误只进日志（规格 DM-06）。只读。
 */
export async function readDataDeclaration(
  git: GitRunner,
  repoPath: string,
  commitId: string,
  onError?: ((err: unknown) => void) | undefined,
  limits: { pathsMax: number } = { pathsMax: DEFAULT_PATHS_MAX },
): Promise<ReadDataDeclaration> {
  let text: string;
  try {
    const output = await git.run([
      "--git-dir",
      repoPath,
      "show",
      `${commitId}:${DATA_DECLARATION_FILE}`,
    ]);
    text = output.stdout;
  } catch (err) {
    // git 的报错是英文固定串，不随系统语言变；路径不存在它说 does not exist。
    if (err instanceof GitError && /does not exist/i.test(err.stderr)) return { source: "missing" };
    onError?.(err);
    return { source: "unreadable" };
  }
  const valid = validateDataDeclaration(text, limits);
  return valid.ok ? { source: "deployed", paths: valid.value } : { source: "invalid" };
}

/** 一行名字里不许有的：控制字符（含制表符、换行）——名字要原样交给远端脚本当参数，一行名字里不能再藏换行。 */
const NAME_CONTROL = /\p{Cc}|\u{2028}|\u{2029}/u;

/**
 * 发成那个提交顶层的名字（文件和目录）：`git --git-dir <裸仓> ls-tree -z --name-only <提交>`，只读。
 * 审计拿它对照服务器上发布目录的顶层（规格 DM-41「不在发成那个提交的文件清单里」）。
 * `-z` 让 git 不给带特殊字符的名字加引号（默认的 C 风格引号会把非 ASCII 转成八进制，对不上服务器上的名字）。
 * 读不出（提交号不对、超时）、名字里带控制字符、条数超上限就抛：调用方把这一处记成「文件清单读不出来」。
 */
export async function readTopLevelNames(
  git: GitRunner,
  repoPath: string,
  commitId: string,
): Promise<string[]> {
  const { stdout } = await git.run([
    "--git-dir",
    repoPath,
    "ls-tree",
    "-z",
    "--name-only",
    commitId,
  ]);
  const names = stdout.split("\0").filter((name) => name !== "");
  if (names.length > LIMITS.topNamesMax || names.some((name) => NAME_CONTROL.test(name))) {
    throw new Error(`发成那个提交的顶层名字读不出来：${String(names.length)} 条`);
  }
  return names;
}
