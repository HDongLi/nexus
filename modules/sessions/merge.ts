import { DEFAULT_BRANCH } from "@nexus/projects";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { actorCanSee, actorIdField, isPlatform, operatorOf, type Actor } from "./actor.ts";
import { SANDBOX_CONFLICTED, SANDBOX_MERGED } from "./events.ts";
import { launchPreparedSession } from "./lifecycle.ts";
import type { SandboxRow, SessionRow } from "./repo.ts";
import {
  appendStandaloneEntry,
  type DeliveryItem,
  mergeTempDir,
  MERGE_RECLAIM_GRACE_MS,
  sandboxWorktreeDir,
  type ProjectLocks,
  type SessionsContext,
  type Supervisor,
} from "./shared.ts";
import { deleteBranchArgs, describeSandbox, sandboxBranch } from "./sandbox-state.ts";
import type { SandboxView } from "./views.ts";

/**
 * 合入协议（设计 04「沙盒与合入」，规格 A-49…A-55）：裸仓库没有能 merge 的主工作树，合入在临时树里做；
 * 「默认分支动没动」是协议的核心，步骤按「先备料、后落锤」排。每一颗螺丝：
 *   1 工程级互斥锁（进程内按工程排队，调用方传进来）→ 2 前置检查 → 3 备料（临时树里合并，main 不动）
 *   → 4 撞冲突整体撤回 + 派单 → 5 update-ref CAS 落锤（唯一的提交点）→ 6 同事务记账（失败反向拨回）
 *   → 7 收回（脏树不收，收不干净不算失败）。
 * 冲突是预期内的结果不是失败；git 的非冲突失败一律 500 sessions_merge_failed、main 一个字节不动。
 */

export type MergeResult =
  | { kind: "ok"; view: SandboxView }
  | { kind: "not_found" }
  | { kind: "nothing_to_merge" }
  | { kind: "busy" }
  | { kind: "conflict"; commits: number; dispatched: boolean; dispatchNote: string }
  | { kind: "merge_failed" };

/** 合并提交的说明（A-50）：sandbox(<短名>): 合入任务沙盒 <任务名>。 */
export function mergeCommitMessage(slug: string, task: string): string {
  return `sandbox(${slug}): 合入任务沙盒 ${task}`;
}

/**
 * 撞冲突时派给沙盒代理的固定指令（A-52）。指令文本是模块里的一段常量；以 user 条目落轨迹
 * （senderId 为空），派单不走安检——文本是平台自己的、没有凭据，拦了它冲突就永远解不了。
 */
export const CONFLICT_INSTRUCTION =
  "合入撞上了冲突。请把默认分支并进自己的分支（git merge main），逐个解决冲突后提交。" +
  "不推送，不变基，不动默认分支；解完之后由人再点一次合入。";

export interface MergeDeps {
  ctx: SessionsContext;
  supervisor: Supervisor;
  locks: ProjectLocks;
}

/** 摘掉合入临时树（成败都收）：先摘登记再删目录，残登记 prune 兜底。尽力而为，不抛。 */
async function removeTempTree(
  ctx: SessionsContext,
  projectId: string,
  sandboxId: string,
): Promise<void> {
  const repoPath = ctx.deps.projectRepoPath(projectId);
  const dir = mergeTempDir(ctx.deps.projectsRoot, sandboxId);
  try {
    await ctx.deps.git.run(["worktree", "remove", "--force", dir], repoPath);
  } catch {
    await ctx.deps.git.run(["worktree", "prune"], repoPath).catch(() => undefined);
  }
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/** 撞冲突后给沙盒的会话派固定指令（A-52）：以 user 条目落轨迹，会话没在跑先拉起（cause 沙盒冲突）。 */
async function dispatchResolution(
  ctx: SessionsContext,
  supervisor: Supervisor,
  session: SessionRow,
  actorId: string | undefined,
  traceId: string | undefined,
): Promise<{ dispatched: boolean; note: string }> {
  // 指令先落轨迹（A-52）：以 user 条目记，senderId 为空；派没派成都留着（轨迹一条不少）。
  const entry = await appendStandaloneEntry(ctx.deps, session.id, {
    kind: "user",
    text: CONFLICT_INSTRUCTION,
    tool: "",
    callId: "",
    senderId: null,
    attachments: [],
    at: ctx.now(),
    truncated: false,
    delivered: false,
  });
  const item: DeliveryItem = {
    seq: entry.seq,
    command: { type: "message", text: CONFLICT_INSTRUCTION },
  };
  if (supervisor.isLive(session.id)) {
    if (await supervisor.deliverNow(session.id, item)) {
      return { dispatched: true, note: "已把解冲突的指令派给沙盒的会话。" };
    }
    supervisor.enqueueDelivery(session.id, item);
    return { dispatched: true, note: "解冲突的指令排进了沙盒会话的待投递队列。" };
  }
  const outcome = await launchPreparedSession(
    ctx,
    supervisor,
    session,
    "sandbox_conflict",
    actorId,
    traceId,
  );
  if (outcome === "launched" || outcome === "already") {
    supervisor.enqueueDelivery(session.id, item);
    return { dispatched: true, note: "沙盒的会话已重新拉起，解冲突的指令排进了队列。" };
  }
  const reason =
    outcome === "unavailable"
      ? "沙盒的助手现在用不了"
      : outcome === "closed"
        ? "沙盒已经收场"
        : "代理进程没有拉起来";
  ctx.deps.log.warn(
    { sessionId: session.id, requestId: traceId, outcome },
    "解冲突的指令没有派出去",
  );
  return {
    dispatched: false,
    note: `指令没有派成：${reason}。沙盒仍是冲突状态，可以再点一次合入重试。`,
  };
}

/**
 * 合入（A-49…A-55）。前置三查（看不见、没得合、在忙）都不动任何东西；备料在临时树里做，
 * main 的引用到落锤前一个字节没动；落锤是带期望旧值的 CAS；记账失败反向拨回。
 * 2026-11-29 第 5 片加盖：收 Actor。平台调用方合的（队列收尾）记账里 mergedById 是空、事件不带 actorId、
 * 停会话的原因照旧是 platform、冲突派单不带操作者。人合的照旧，另把人记进 mergedById（Q-24 要「人合的带合入的人」）。
 */
export async function mergeSandbox(
  deps: MergeDeps,
  actor: Actor,
  projectId: string,
  sandboxId: string,
  traceId: string | undefined,
): Promise<MergeResult> {
  const { ctx, supervisor, locks } = deps;
  if (!(await actorCanSee(ctx, actor, projectId))) return { kind: "not_found" };
  const row = await ctx.deps.repo.findSandboxById(ctx.deps.db, sandboxId);
  if (row === undefined || row.projectId !== projectId) return { kind: "not_found" };
  return locks.run(projectId, () => mergeLocked(ctx, supervisor, actor, projectId, row, traceId));
}

async function mergeLocked(
  ctx: SessionsContext,
  supervisor: Supervisor,
  actor: Actor,
  projectId: string,
  row: SandboxRow,
  traceId: string | undefined,
): Promise<MergeResult> {
  const repoPath = ctx.deps.projectRepoPath(projectId);

  // 前置检查（A-49）：已合入/已废弃的分支已经不在了，同一个 409。
  if (row.mergedAt !== null || row.discardedAt !== null) return { kind: "nothing_to_merge" };
  const session = await ctx.deps.repo.findSessionById(ctx.deps.db, row.sessionId);
  if (session === undefined) return { kind: "nothing_to_merge" };
  // 沙盒的代理正在处理就不合（A-49）：合入要摘它的树，正干着的活会被踩。
  if (supervisor.isWorking(session.id) || session.working) return { kind: "busy" };

  let unmerged = 0;
  try {
    const { stdout } = await ctx.deps.git.run(
      ["rev-list", "--count", `refs/heads/${DEFAULT_BRANCH}..refs/heads/${row.branch}`],
      repoPath,
    );
    unmerged = Number(stdout.trim()) || 0;
    if (unmerged === 0) return { kind: "nothing_to_merge" };
  } catch {
    // 分支不在或数不出来：按「没得合」回（A-49 的两样并成一条码）。
    return { kind: "nothing_to_merge" };
  }

  // ---- 备料：到此为止 main 的引用一个字节没动，合并提交只活在临时树的 HEAD 上。 ----
  let oldMain: string;
  try {
    const { stdout } = await ctx.deps.git.run(
      ["rev-parse", `refs/heads/${DEFAULT_BRANCH}`],
      repoPath,
    );
    oldMain = stdout.trim();
    const dir = mergeTempDir(ctx.deps.projectsRoot, row.id);
    await mkdir(dirname(dir), { recursive: true });
    await ctx.deps.git.run(["worktree", "add", "--detach", dir, oldMain], repoPath);
    const slug = (await ctx.deps.slugOf(projectId)) ?? projectId;
    await ctx.deps.git.run(
      ["merge", "--no-ff", "-m", mergeCommitMessage(slug, row.task), row.branch],
      dir,
    );
  } catch (err: unknown) {
    // 撞冲突是预期内的结果（A-51）：整体撤回 + 派单 + 记冲突。别的失败：删临时树、回 500，main 没动。
    if (await isConflict(ctx, row.id)) {
      return mergeConflicted(ctx, supervisor, actor, projectId, row, session, unmerged, traceId);
    }
    ctx.deps.log.error({ sandboxId: row.id, requestId: traceId, err }, "合入的备料没有做完");
    await removeTempTree(ctx, projectId, row.id);
    return { kind: "merge_failed" };
  }

  // ---- 落锤（唯一的提交点）：带期望旧值的比较并交换。锁是第一道保险，CAS 是第二道。 ----
  let newCommit: string;
  try {
    const dir = mergeTempDir(ctx.deps.projectsRoot, row.id);
    const head = await ctx.deps.git.run(["rev-parse", "HEAD"], dir);
    newCommit = head.stdout.trim();
    await ctx.deps.git.run(
      ["update-ref", `refs/heads/${DEFAULT_BRANCH}`, newCommit, oldMain],
      repoPath,
    );
  } catch (err: unknown) {
    ctx.deps.log.error({ sandboxId: row.id, requestId: traceId, err }, "合入的落锤没有落下去");
    await removeTempTree(ctx, projectId, row.id);
    return { kind: "merge_failed" };
  }

  // ---- 记账（同事务）：合并提交、时刻、合入的人 + 结束沙盒会话 + 发事件。失败反向拨回（A-55）。 ----
  // 合入的人：人是本人，平台是空（2026-11-29 第 5 片加盖，设计 05 第 7 条）。
  const mergedById = isPlatform(actor) ? null : actor.id;
  try {
    await ctx.deps.db.transaction(async (tx) => {
      await ctx.deps.repo.updateSandbox(tx, row.id, {
        mergeCommit: newCommit,
        mergedAt: ctx.now(),
        mergedById,
      });
      await ctx.deps.repo.updateSession(tx, row.sessionId, {
        status: "stopped",
        working: false,
        lastExitAt: ctx.now(),
        lastExitReason: "platform",
      });
      await ctx.emit(
        tx,
        SANDBOX_MERGED,
        row.id,
        {
          sandboxId: row.id,
          projectId,
          task: row.task,
          mergeCommit: newCommit,
          commits: unmerged,
          ...actorIdField(mergedById),
        },
        traceId,
      );
    });
  } catch (err: unknown) {
    // 反向落锤（A-55）：把 main 拨回合入前，期望旧值 = 新提交。反向也失败记错误日志，启动对账兜底。
    ctx.deps.log.error(
      { sandboxId: row.id, requestId: traceId, err },
      "合入的记账没有落下去，拨回 main",
    );
    try {
      await ctx.deps.git.run(
        ["update-ref", `refs/heads/${DEFAULT_BRANCH}`, oldMain, newCommit],
        repoPath,
      );
    } catch (reverse: unknown) {
      ctx.deps.log.error(
        { sandboxId: row.id, requestId: traceId, err: reverse, oldMain, newCommit },
        "合入的反向拨回也失败了：默认分支停在合并提交上，等启动对账兜底",
      );
    }
    await removeTempTree(ctx, projectId, row.id);
    return { kind: "merge_failed" };
  }

  ctx.notifyMerged(projectId, newCommit, traceId); // 记账提交之后叫醒发布模块（设计 06b 的快路），在收回之前
  // ---- 收回（A-54）：短宽限停进程、删凭据、摘临时树；脏树不摘不删，等人废弃。收不干净不算失败。 ----
  const view = await reclaim(ctx, supervisor, actor, projectId, row, traceId);
  return { kind: "ok", view };
}

/** 临时树里有没有没解完的冲突（A-51 的判据）：ls-files --unmerged 列出未解的路径。 */
async function isConflict(ctx: SessionsContext, sandboxId: string): Promise<boolean> {
  const dir = mergeTempDir(ctx.deps.projectsRoot, sandboxId);
  try {
    const { stdout } = await ctx.deps.git.run(["ls-files", "--unmerged"], dir);
    return stdout.trim() !== "";
  } catch {
    return false;
  }
}

/** 冲突收场（A-51、A-52）：撤回临时树、记 lastConflictAt、发 conflicted、派固定指令，回 409。 */
async function mergeConflicted(
  ctx: SessionsContext,
  supervisor: Supervisor,
  actor: Actor,
  projectId: string,
  row: SandboxRow,
  session: SessionRow,
  unmerged: number,
  traceId: string | undefined,
): Promise<MergeResult> {
  // 整体撤回：临时树里 merge --abort、摘掉临时树。默认分支一个提交都没动过（备料在临时树里）。
  const dir = mergeTempDir(ctx.deps.projectsRoot, row.id);
  await ctx.deps.git.run(["merge", "--abort"], dir).catch(() => undefined);
  await removeTempTree(ctx, projectId, row.id);
  // 先派单再记账：事件的 resolveDispatched 要写派单的结果（A-52）。
  const dispatch = await dispatchResolution(ctx, supervisor, session, operatorOf(actor), traceId);
  try {
    await ctx.deps.db.transaction(async (tx) => {
      await ctx.deps.repo.updateSandbox(tx, row.id, { lastConflictAt: ctx.now() });
      await ctx.emit(
        tx,
        SANDBOX_CONFLICTED,
        row.id,
        {
          sandboxId: row.id,
          projectId,
          task: row.task,
          commits: unmerged,
          ...actorIdField(operatorOf(actor)),
          resolveDispatched: dispatch.dispatched,
        },
        traceId,
      );
    });
  } catch (err: unknown) {
    ctx.deps.log.error({ sandboxId: row.id, requestId: traceId, err }, "冲突记录没有落下去");
    throw err;
  }
  return {
    kind: "conflict",
    commits: unmerged,
    dispatched: dispatch.dispatched,
    dispatchNote: dispatch.note,
  };
}

/** 合入后的收回序列（A-54）。任何一步收不干净只记日志：合入已经成了，不能因为扫尾回失败。 */
async function reclaim(
  ctx: SessionsContext,
  supervisor: Supervisor,
  actor: Actor,
  projectId: string,
  row: SandboxRow,
  traceId: string | undefined,
): Promise<SandboxView> {
  const repoPath = ctx.deps.projectRepoPath(projectId);
  const taskDir = sandboxWorktreeDir(ctx.deps.projectsRoot, projectId, row.task);

  // 短宽限请进程退出；凭据随进程结束删行，不在册的（本来就没在跑）兜底再删一遍。
  if (
    supervisor.requestStop({
      sessionId: row.sessionId,
      reason: "platform",
      ...(isPlatform(actor) ? {} : { actorId: actor.id }),
      traceId,
    })
  ) {
    if (!(await supervisor.awaitExit(row.sessionId, MERGE_RECLAIM_GRACE_MS))) {
      ctx.deps.log.warn(
        { sandboxId: row.id, requestId: traceId },
        "合入收回时进程没有在宽限内退出",
      );
    }
  }
  await ctx.deps.repo.deleteCredentialsOfSession(ctx.deps.db, row.sessionId);
  await removeTempTree(ctx, projectId, row.id);

  // 脏树不摘不删（A-54）：记录仍是 merged，清单里带着未提交改动的标记，等人废弃。
  // status 数不出来也按脏算：宁可多留一棵树，不可吞掉别人的工作。
  let dirty = false;
  try {
    const { stdout } = await ctx.deps.git.run(["status", "--porcelain"], taskDir);
    dirty = stdout.trim() !== "";
  } catch {
    dirty = true;
  }
  if (!dirty) {
    try {
      await ctx.deps.git.run(["worktree", "remove", "--force", taskDir], repoPath);
    } catch {
      // remove 拒了（脏登记挡路）：目录端掉之后 prune 清登记（2026-11-29 实弹：prune 在 rm 之前跑，登记没清，
      // 当时的 branch -D 拒删，分支漏删）。删分支 2026-12-04 起是 update-ref -d（T-0107），不再看登记；理由见 deleteBranchArgs。
    }
    await rm(taskDir, { recursive: true, force: true }).catch(() => undefined);
    await ctx.deps.git.run(["worktree", "prune"], repoPath).catch(() => undefined);
    await ctx.deps.git.run(deleteBranchArgs(row.branch), repoPath).catch(() => undefined);
  } else {
    // 没摘树就摘不了登记里的引用：prune 不跑，等废弃（A-58）时再走 cleanupBranchAndWorktree 同款序列。
    ctx.deps.log.info?.(
      { sandboxId: row.id, requestId: traceId, task: row.task, branch: sandboxBranch(row.task) },
      "合入后任务工作树里还有未提交改动：不摘不删，等人废弃",
    );
  }

  const fresh = await ctx.deps.repo.findSandboxById(ctx.deps.db, row.id);
  return describeSandbox(ctx, fresh ?? row);
}
