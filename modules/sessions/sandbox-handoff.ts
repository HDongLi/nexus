import { rm } from "node:fs/promises";
import type { SandboxRow } from "./repo.ts";
import { deleteBranchArgs, dirExists } from "./sandbox-state.ts";
import { sandboxWorktreeDir, type SessionsContext } from "./shared.ts";

/**
 * 讨论转沙盒的归属校验与沙盒工作树辅助（2026-12-10 T-0113 设计 1A §4）。
 * 从 sandboxes.ts 拆出以守住单文件 400 行上限（铁律 8），并给 modules/queue 提供只读同工程会话校验出口。
 */

/**
 * 校验 sourceSessionId 是否为同工程的长保留问答会话（main 或 chat，2026-12-10 T-0113 §4）：
 * 不存在、属于别的工程、或是沙盒会话一律回 false（调用方统一回 400 invalid_request，零枚举泄露）。
 * 只读库，不跑 git、不起子进程。
 */
export async function isTalkSessionOfProject(
  ctx: SessionsContext,
  projectId: string,
  sessionId: string,
): Promise<boolean> {
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, sessionId);
  return (
    session !== undefined &&
    session.projectId === projectId &&
    (session.kind === "main" || session.kind === "chat")
  );
}

/**
 * 工作树目录不在就重新挂上（A-46 的续挂）：分支在、提交都在。尽力而为：挂不上记警告不拦路——
 * 清单会显成 missing，合入与废弃照样能从裸仓走（分支在裸仓里）。
 */
export async function reattachWorktree(ctx: SessionsContext, row: SandboxRow): Promise<void> {
  const repoPath = ctx.deps.projectRepoPath(row.projectId);
  const dir = sandboxWorktreeDir(ctx.deps.projectsRoot, row.projectId, row.task);
  if (await dirExists(dir)) return;
  try {
    await ctx.deps.git.run(["worktree", "add", dir, `refs/heads/${row.branch}`], repoPath);
  } catch (err: unknown) {
    // 残登记挡路（目录被手工删了、登记还在）：prune 一把再试一次；还不行就交给清单显 missing。
    try {
      await ctx.deps.git.run(["worktree", "prune"], repoPath);
      await ctx.deps.git.run(["worktree", "add", dir, `refs/heads/${row.branch}`], repoPath);
    } catch {
      ctx.deps.log.warn({ sandboxId: row.id, err }, "沙盒的工作树没有挂回去");
    }
  }
}

/** 摘任务工作树、删任务分支（建沙盒的事务失败退场与废弃共用；尽力而为，失败记日志）。 */
export async function cleanupBranchAndWorktree(
  ctx: SessionsContext,
  projectId: string,
  task: string,
  branch: string,
): Promise<void> {
  const repoPath = ctx.deps.projectRepoPath(projectId);
  const dir = sandboxWorktreeDir(ctx.deps.projectsRoot, projectId, task);
  await ctx.deps.git
    .run(["worktree", "remove", "--force", dir], repoPath)
    .catch(() => ctx.deps.git.run(["worktree", "prune"], repoPath).then(() => undefined));
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  // 删分支走 update-ref -d（T-0107，2026-12-04）：branch -D 会改写裸仓的 config，改写那一瞬并发读工程详情的 git log
  // 退 128、页面 500；审查者取证在 review-11b「范围外的发现」，理由全文见 deleteBranchArgs。
  await ctx.deps.git.run(deleteBranchArgs(branch), repoPath).catch(() => undefined);
}
