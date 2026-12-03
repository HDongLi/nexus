/**
 * 撞名后的候选名字（规格 PD-09，设计 10「三个选择」里的保留两者，2026-12-03 T-0092）。
 * 和服务器 modules/project-docs/rules.ts 的 uniqueNameCandidates 是同一条规则的另一份实现：
 * apps/web 不能 import 模块（铁律 2、`pnpm run arch`），所以这里照抄一遍规则，单元测试钉住样本。
 * 规则：主名加「 (N)」再接原来的扩展名，N 从 1 到 999；扩展名是最后一个 `.` 之后的段，且那个 `.` 不是第一个字符。
 */

/** 一个码点算一个：长度按码点数，一个四字节字符算一个。 */
export const codePointLength = (value: string): number => [...value].length;

/** 名字至多 255 个码点（规格 PD-08）。 */
export const NAME_MAX_CODE_POINTS = 255;
/** 「 (N)」从 1 试到 999，不再往上找（规格 PD-09）。 */
export const UNIQUE_MAX = 999;
/** 加完序号也不许过 255 个码点：留「 (999)」这么长的余量。 */
const UNIQUE_SUFFIX_MAX = " (999)".length;

/** 名字拆成主名和扩展名：`.env` 的点在第一个字符，不算扩展名（候选是 `.env (1)`）；结尾是点的不算。 */
export function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { stem: name, extension: "" };
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

/** 第 n 个候选：主名加「 (n)」再接扩展名。 */
export function numberedName(name: string, n: number): string {
  const { stem, extension } = splitExtension(name);
  return `${stem} (${String(n)})${extension}`;
}

/**
 * 候选名字，从「 (1)」起：加完超过 255 个码点的候选不列（主名太长时只列加得上的）。
 * 999 个都占着由调用方决定怎么办（页面上那一行留在待选，规格 PD-52）。
 */
export function uniqueNameCandidates(name: string): string[] {
  if (codePointLength(name) + UNIQUE_SUFFIX_MAX > NAME_MAX_CODE_POINTS) {
    const out: string[] = [];
    for (let n = 1; n <= UNIQUE_MAX; n++) {
      const candidate = numberedName(name, n);
      if (codePointLength(candidate) <= NAME_MAX_CODE_POINTS) out.push(candidate);
    }
    return out;
  }
  return Array.from({ length: UNIQUE_MAX }, (_unused, index) => numberedName(name, index + 1));
}
