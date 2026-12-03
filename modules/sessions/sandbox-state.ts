import { DEFAULT_BRANCH } from "@nexus/projects";
import { access } from "node:fs/promises";
import type { SandboxRow } from "./repo.ts";
import type { SandboxView } from "./views.ts";
import type { SandboxState } from "./schemas.ts";
import { SANDBOX_BRANCH_PREFIX, sandboxWorktreeDir, type SessionsContext } from "./shared.ts";
import { actorCanSee, type Actor } from "./actor.ts";

/**
 * 沙盒的状态现算与观察（规格 A-47、A-48）。拆出这个文件只因为铁律 8 的行数上限：
 * 建、废弃、清残在 sandboxes.ts，合入协议在 merge.ts。git 至多三条一个沙盒（领先、落后、脏树）。
 */

/** 一个沙盒现场观察出来的四样（A-48：不存库，清单按它现算）。 */
export interface SandboxObservation {
  /** 任务工作树在不在盘上。不在是 missing（第一判，不用跑 git）。 */
  present: boolean;
  /** 这一轮要跑的 git 有失败或超时的：unknown，ahead、behind 留空（A-47）。 */
  failed: boolean;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
}

/**
 * 状态怎么判（A-48 的次序，设计 04「沙盒与合入」）：废弃 discarded（清单里不回，函数总管它）
 * → 已合入 merged（判在 dirty 之前：合入时没收走的脏树，状态仍是 merged、带 dirty 标记，A-54）
 * → 目录不在 missing → git 失败 unknown → 撞过冲突未合：落后 >0 conflict、=0 resolved
 * → 有未合入提交 ready → 有未提交改动 dirty → 其余 idle。
 * 纯函数：单元测试表驱动九态（设计 04「验证」），不碰数据库、不起 git。
 */
export function computeSandboxState(
  row: Pick<SandboxRow, "mergedAt" | "discardedAt" | "lastConflictAt">,
  obs: Pick<SandboxObservation, "present" | "failed" | "ahead" | "behind" | "dirty">,
): SandboxState {
  if (row.discardedAt !== null) return "discarded";
  if (row.mergedAt !== null) return "merged";
  if (!obs.present) return "missing";
  if (obs.failed) return "unknown";
  if (row.lastConflictAt !== null) {
    return (obs.behind ?? 1) > 0 ? "conflict" : "resolved";
  }
  if ((obs.ahead ?? 0) > 0) return "ready";
  if (obs.dirty) return "dirty";
  return "idle";
}

/**
 * 一个沙盒的现场观察。git 至多三条：领先、落后、脏树（A-47 的预算是四条，还有富余）；
 * 已合入的不再数提交（分支已删，数了也失败）：ahead、behind 留空。一个沙盒的 git 出事只它自己
 * unknown、字段留空，别的照常（A-47）。
 */
async function observeSandbox(ctx: SessionsContext, row: SandboxRow): Promise<SandboxObservation> {
  const repoPath = ctx.deps.projectRepoPath(row.projectId);
  const dir = sandboxWorktreeDir(ctx.deps.projectsRoot, row.projectId, row.task);
  const present = await dirExists(dir);
  let ahead: number | null = null;
  let behind: number | null = null;
  let failed = false;
  if (row.mergedAt === null) {
    for (const direction of ["ahead", "behind"] as const) {
      const range =
        direction === "ahead"
          ? `refs/heads/${DEFAULT_BRANCH}..refs/heads/${row.branch}`
          : `refs/heads/${row.branch}..refs/heads/${DEFAULT_BRANCH}`;
      try {
        const { stdout } = await ctx.deps.git.run(["rev-list", "--count", range], repoPath);
        const count = Number(stdout.trim());
        if (!Number.isInteger(count) || count < 0)
          throw new Error(`rev-list 的输出读不懂：${stdout}`);
        if (direction === "ahead") ahead = count;
        else behind = count;
      } catch {
        failed = true;
      }
    }
  }
  let dirty = false;
  if (present) {
    try {
      const { stdout } = await ctx.deps.git.run(["status", "--porcelain"], dir);
      dirty = stdout.trim() !== "";
    } catch {
      failed = true;
    }
  }
  return { present, failed, ahead, behind, dirty };
}

/** 一个沙盒的完整视图：库里的行加现场算的四样。建、清单、合入的回应都用它。 */
export async function describeSandbox(ctx: SessionsContext, row: SandboxRow): Promise<SandboxView> {
  const obs = await observeSandbox(ctx, row);
  return {
    row,
    state: computeSandboxState(row, obs),
    ahead: obs.ahead,
    behind: obs.behind,
    dirty: obs.dirty,
  };
}

/**
 * 清单（A-47）：没废弃的，状态现算。看不见的工程回 undefined（调用方翻 404）。
 * 2026-11-29 第 5 片加盖：收 Actor——平台调用方（队列转等人时看一眼分支上有没有改动）不判可见性。
 */
export async function listSandboxes(
  ctx: SessionsContext,
  actor: Actor,
  projectId: string,
): Promise<SandboxView[] | undefined> {
  if (!(await actorCanSee(ctx, actor, projectId))) return undefined;
  const rows = await ctx.deps.repo.listActiveOfProject(ctx.deps.db, projectId);
  const views: SandboxView[] = [];
  for (const row of rows) views.push(await describeSandbox(ctx, row));
  return views;
}

/** 任务分支名（设计 04：nexus-task/<任务名>）。 */
export function sandboxBranch(task: string): string {
  return `${SANDBOX_BRANCH_PREFIX}${task}`;
}

/**
 * 清任务分支的那一条 git 命令（2026-12-04 T-0107 定下）：`update-ref -d refs/heads/<分支>`，不用 `branch -D`。
 * 为什么：`branch -D` 清 `branch.<名字>.*` 配置段时改写裸仓的 config（写 config.lock、再改名盖掉），哪怕根本没有
 * 这一段——平台次序里唯一动 config 的就是它。改写的那一瞬，恰好起步的 `git log`（工程详情的 readHead）读不了
 * config、退 128，页面回 500（审查者取证在 review-11b「范围外的发现」：约 8000 次并发读里 1 次，git 原话是
 * `unable to access '<裸仓>/config': Permission denied`）。`update-ref -d` 只删引用：分支照样删得掉（连 reflog）、
 * config 一个字节不动；工作树登记没清掉时也删得掉（`branch -D` 会拒删，2026-11-29 那次分支漏删的源头）。
 * 工程模块的 readHead 不动、不加重试（编排者裁决）：平台里还有别的写 config 的路（人手动、别的工具），留给真有人踩到再议。
 * 合入收场、废弃、建沙盒的事务失败退场三处都从这里拿命令，别再各写各的。
 */
export function deleteBranchArgs(branch: string): string[] {
  return ["update-ref", "-d", `refs/heads/${branch}`];
}

/** 目录在不在盘上（异步；闸不许请求路径上有同步文件调用）。废弃与合入的收场也用它。 */
export async function dirExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
