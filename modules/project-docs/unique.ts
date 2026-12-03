import { join } from "node:path";
import { uniqueNameCandidates } from "./rules.ts";

/**
 * 按不撞名的名字落一样东西（规格 PD-09；设计 10「撞名的判定不看清单、直接试」；2026-12-03 T-0091）。
 * 原先住在 fs-ops.ts；2026-12-03 独立审查后 fs-ops.ts 到了 400 行的线，它不碰文件系统，搬出来自成一个文件。
 */
/**
 * 按不撞名的名字落一样东西（规格 PD-09；设计 10「撞名的判定不看清单、直接试」）：原名先试，attempt 回 false
 * （「已存在」）就试下一个候选，到 999 为止；用尽回 undefined，由调用方回 409。两个请求同时挑中同一个候选时，
 * 文件系统让恰有一个成——完整性交给文件系统。
 */
export async function withUniqueName(
  dir: string,
  name: string,
  attempt: (absolute: string) => Promise<boolean>,
): Promise<string | undefined> {
  const first = join(dir, name);
  if (await attempt(first)) return first;
  for (const candidate of uniqueNameCandidates(name)) {
    const absolute = join(dir, candidate);
    if (await attempt(absolute)) return absolute;
  }
  return undefined;
}
