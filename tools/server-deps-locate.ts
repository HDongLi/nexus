// 装依赖用得上的两件纯逻辑（T-0070 续，2026-12-02）：pnpm 在哪、install.log 跑完没有。单元测试在 server-deps.test.ts；
// 入口 server-deps.ts 不进测试（同试用启动器的分法）。
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";

export const INSTALL_LOG = "install.log";
/** 日志最后一行的开头，等号后面是 pnpm 的退出码。 */
export const EXIT_LINE = "EXIT=";

/**
 * pnpm 的可执行文件在哪。pnpm 12 是一个独立的 pnpm.exe：`npm install -g pnpm` 把它放在
 * `%APPDATA%\npm\node_modules\pnpm\pnpm.exe`（按装它的那个账户），独立安装脚本放在 `%PNPM_HOME%`。
 * 服务账户的 PATH 上未必有它（2026-12-02 真机：服务账户的用户 PATH 里就没有），所以不靠 PATH，按位置找。
 */
export function pnpmCandidates(env: NodeJS.ProcessEnv, execPath: string): string[] {
  const out: string[] = [];
  if (typeof env.PNPM_HOME === "string" && env.PNPM_HOME !== "") {
    out.push(join(env.PNPM_HOME, "pnpm.exe"));
  }
  if (typeof env.APPDATA === "string" && env.APPDATA !== "") {
    out.push(join(env.APPDATA, "npm", "node_modules", "pnpm", "pnpm.exe"));
  }
  out.push(join(dirname(execPath), "node_modules", "pnpm", "pnpm.exe"));
  return out;
}

/** 第一个在的候选；都不在回 undefined，由调用方说怎么办。 */
export async function findPnpm(
  env: NodeJS.ProcessEnv,
  execPath: string,
): Promise<string | undefined> {
  for (const file of pnpmCandidates(env, execPath)) {
    if (
      await access(file).then(
        () => true,
        () => false,
      )
    )
      return file;
  }
  return undefined;
}

/**
 * install.log 跑完没有：最后一行是 EXIT=<码> 就是跑完了，回退出码；没有、或不是整数，回 undefined
 * （还在跑，或者起不来）。收尾行之后还有输出也不算：pnpm 的收尾一定是最后一行。
 */
export function exitCodeFromLog(text: string): number | undefined {
  const last = text.trimEnd().split(/\r?\n/u).pop() ?? "";
  if (!last.startsWith(EXIT_LINE)) return undefined;
  const raw = last.slice(EXIT_LINE.length).trim();
  // 等号后面什么都没有不算（Number("") 是 0，会把写了一半的那一行当成「成功」）。
  if (raw === "") return undefined;
  const code = Number(raw);
  return Number.isInteger(code) ? code : undefined;
}
