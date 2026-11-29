import type { GitRunner } from "@nexus/projects";
import { createGitRunner } from "@nexus/projects";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, TEST_IDENTITY } from "./sandboxes.ts";

/**
 * 队列集成测试里 git 这一侧的小抄（2026-11-29，T-0035）：可以开关的失败桩、挂起桩，
 * 在沙盒工作树里造提交、造冲突、造没提交的改动。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

/** 合入的备料那一步（会话模块 merge.ts）：一拍里只有合入才会跑它。 */
export const isMergeCall = (args: readonly string[]): boolean =>
  args[0] === "merge" && args[1] === "--no-ff";

/** 废弃与合入收回时摘树的命令。 */
export const isRemoveCall = (args: readonly string[]): boolean =>
  args[0] === "worktree" && (args[1] === "remove" || args[1] === "prune");

/**
 * 可以开关的失败桩：armed 时命中 hit 的命令直接失败（原因是一句桩话，带不带路径由调用方定），
 * 其余照常跑真 git。失败桩的报错原文不许出现在接口上（规格 Q-06），测试拿它去对。
 */
export function failingGitWhen(
  state: { armed: boolean },
  hit: (args: readonly string[]) => boolean,
  inner: GitRunner = createGitRunner(),
): GitRunner {
  return {
    async run(args, cwd) {
      if (state.armed && hit(args)) throw new Error(`桩：git ${args.join(" ")} 故意失败`);
      return inner.run(args, cwd);
    },
  };
}

/**
 * 挂起桩：命中 hit 的第一条命令停在一道闸后面，release() 才接着跑；waitHanging() 等到它真的停住。
 * 派发器的「不叠拍」「关停最多等 10 秒」要一拍卡住（规格 Q-22、Q-47）。
 */
export function hangingGit(
  hit: (args: readonly string[]) => boolean,
  inner: GitRunner = createGitRunner(),
): { runner: GitRunner; waitHanging(): Promise<void>; release(): void } {
  let opened: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const runner: GitRunner = {
    async run(args, cwd) {
      if (hit(args)) {
        if (gate === undefined) {
          gate = new Promise<void>((resolve) => {
            opened = resolve;
          });
        }
        await gate;
      }
      return inner.run(args, cwd);
    },
  };
  return {
    runner,
    async waitHanging() {
      const deadline = performance.now() + 15_000;
      while (opened === undefined) {
        if (performance.now() > deadline) throw new Error("git 桩没有等到要挂住的那条命令");
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    },
    release() {
      opened?.();
    },
  };
}

/** 在一棵工作树里把 README 的标题改掉并提交（测试身份）：主线与沙盒改同一行就是冲突。 */
export async function retitleReadme(dir: string, line: string): Promise<void> {
  await writeFile(join(dir, "README.md"), `# ${line}\n`, "utf8");
  await git([...TEST_IDENTITY, "add", "-A"], dir);
  await git([...TEST_IDENTITY, "commit", "-q", "-m", `改标题：${line}`], dir);
}

/** 在工作树里放一个没提交的文件。 */
export async function dirtyFile(dir: string, name: string): Promise<void> {
  await writeFile(join(dir, name), "没提交的改动\n", "utf8");
}

/**
 * 「代理把默认分支并进来」：把 main 合进沙盒分支，冲突处按 resolution 写死，补一笔合并提交。
 * 合进来之前先解决冲突（改标题那一步的 add + commit 就是解冲突的提交）。
 * 合完校验 main 确实在沙盒分支的历史里，不在就把 git 的输出抛出来——这个函数之前把 merge 的
 * 报错吞掉了（2026-11-29 CI 实弹：Linux 上第二次合入仍冲突，现场只说「第 2 轮」，看不出是
 * 这一步没合进去，还是合进去了平台仍判冲突）。
 */
export async function mergeMainIn(dir: string, resolution: string): Promise<void> {
  // 冲突是预期的：merge 退出非零，但 MERGE_HEAD 已写，接着解冲突再提交就是合并提交。
  // 带上测试身份：merge 冲突后接着提交要写提交者，CI 的 runner 上没有全局 git 身份，
  // 不带就「Committer identity unknown」、merge 根本不执行（2026-11-29 CI #31 实弹：之前这句报错被
  // 吞掉，表现为「第二次合入仍冲突」）。冲突是预期的：退出非零但 MERGE_HEAD 已写。
  const mergeOut = await git(
    [...TEST_IDENTITY, "merge", "--no-edit", "refs/heads/main"],
    dir,
  ).catch((err: unknown) => `merge 没有干净合上（冲突是预期的）：${String(err)}`);
  await retitleReadme(dir, resolution);
  const parents = await git(["log", "--format=%P", "-1", "HEAD"], dir);
  const containsMain = await git(
    ["merge-base", "--is-ancestor", "refs/heads/main", "HEAD"],
    dir,
  ).then(
    () => true,
    () => false,
  );
  if (!containsMain || parents.trim().split(" ").length !== 2) {
    throw new Error(
      `把 main 并进沙盒分支没有成为合并提交：父=${parents.trim() || "（空）"}；main 在历史里=${String(containsMain)}；merge 的输出：${mergeOut}`,
    );
  }
}
