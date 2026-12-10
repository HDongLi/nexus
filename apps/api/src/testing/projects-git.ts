import { createGitRunner, type GitRunner } from "@nexus/projects";
import { execFile } from "node:child_process";

/**
 * 工程集成测试的 git 桩与命令辅助（2026-12-10 T-0115 从 testing/projects.ts 拆出，守住 400 行红线并由原文件原样转出）。
 */

/** 测试自己用的真 git：读仓库、克隆仓库来断言。带的是调用方给的进程环境，不给就是开发者本机的配置。 */
export function git(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: env === undefined ? undefined : { ...process.env, ...env },
        encoding: "utf8",
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args.join(" ")}：${stderr || err.message}`));
        else resolve(stdout);
      },
    );
  });
}

/** 一个像样的最新提交：编号、提交时间、标题。 */
export const CANNED_HEAD = `${"a".repeat(40)}
2026-11-27T00:00:00+00:00
Initial commit
`;

/**
 * 只会读最新提交的 git 桩：`log` 那条命令回 CANNED_HEAD，别的命令直接失败。
 * 记录是直接种进表的、没有仓库，但用例要看「详情回得出来」时用它，不必为一条记录去起真 git。
 */
export function cannedGit(): GitRunner {
  return {
    async run(args) {
      if (args.includes("log")) return { stdout: CANNED_HEAD, stderr: "" };
      throw new Error(`这个桩只会读最新提交，收到的是 git ${args.join(" ")}`);
    },
  };
}

/** 数调用次数的执行器，底下还是真的 git。清单那一条不许跑 git（规格 P-09），详情恰好一次（P-25）。 */
export function countingGit(real: GitRunner = createGitRunner()): GitRunner & { count(): number } {
  let calls = 0;
  return {
    count: () => calls,
    async run(args, cwd) {
      calls += 1;
      return real.run(args, cwd);
    },
  };
}

/**
 * 第 n 次（从 1 数）调用不跑、直接失败的执行器；之前的照常跑真的 git。
 * 这样每一步失败时，前面几步留下的东西是真的留在了盘上（规格 P-20 的「k 取遍每一步」）。
 */
export function failingGit(
  failAt: number,
  real: GitRunner = createGitRunner(),
): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args, cwd) {
      calls.push([...args]);
      if (calls.length === failAt) {
        throw Object.assign(new Error(`桩命令故意失败：git ${args.join(" ")}`), { stub: true });
      }
      return real.run(args, cwd);
    },
  };
}
