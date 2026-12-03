import { DEFAULT_BRANCH } from "@nexus/projects";
import { isUniqueViolation } from "@nexus/db";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { actorCanSee, actorIdField, isPlatform, operatorOf, type Actor } from "./actor.ts";
import { archiveSessionInTx } from "./archive.ts";
import { SANDBOX_CREATED, SANDBOX_DISCARDED } from "./events.ts";
import { insertSessionInTx, launchPreparedSession } from "./lifecycle.ts";
import { isAssistantAvailable } from "./overview.ts";
import { deleteBranchArgs, describeSandbox, dirExists, sandboxBranch } from "./sandbox-state.ts";
import type { SandboxRow } from "./repo.ts";
import type { SandboxView } from "./views.ts";
import {
  DISCARD_KILL_MS,
  findAssistant,
  mergeTempDir,
  sandboxWorktreeDir,
  type ProjectLocks,
  type SessionsContext,
  type Supervisor,
} from "./shared.ts";

/**
 * 任务沙盒的建、废弃、清残对账（规格 A-44…A-46、A-56…A-59）。状态现算与清单在 sandbox-state.ts，
 * 合入协议在 merge.ts；SQL 在 repo.ts（沙盒面），处理函数在 index.ts。
 * 跑 git 的规矩全盘照工程模块：异步带超时、不读用户配置、分支显式给（A-56，执行器是构造参数）。
 */

export type CreateSandboxResult =
  | { kind: "created"; view: SandboxView }
  | { kind: "existing"; view: SandboxView }
  | { kind: "not_found" }
  | { kind: "name_taken" }
  | { kind: "assistant_unknown" }
  | { kind: "assistant_unavailable" }
  | { kind: "quota_exceeded" };

export type DiscardResult =
  | { kind: "ok" }
  | { kind: "not_found" }
  /** 有未合入提交或未提交改动，废弃必须带 force（A-58）。 */
  | { kind: "unmerged"; commits: number; dirty: boolean };

/**
 * 工作树目录不在就重新挂上（A-46 的续挂）：分支在、提交都在。尽力而为：挂不上记警告不拦路——
 * 清单会显成 missing，合入与废弃照样能从裸仓走（分支在裸仓里）。
 */
async function reattachWorktree(ctx: SessionsContext, row: SandboxRow): Promise<void> {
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

/**
 * 建沙盒（A-44…A-46）：配额前置查 → 助手可用 → git（worktree add -b，基线是默认分支当时的提交）
 * → 事务写沙盒行 + 沙盒会话行 + sandbox.created → 铸凭据、踢进程（拉不起来不影响 201）。
 * 备料在工程锁里（同任务并发的第二个进来只会看到已有的，回 200）。
 *
 * 2026-11-29 第 5 片加盖（设计 05「记法」第 3 条）：收 Actor。平台自己建的（队列派发）沙盒行与沙盒会话行
 * 的 createdById 都是空、事件不带 actorId（规格 Q-19：队列建的沙盒不归任何账号），拉起的动因是 queue。
 * 平台替人建的（behalfOf）创建人仍是空，事件里带上那个人（规格裁决 5）。人建的照旧。
 */
export async function createSandbox(
  ctx: SessionsContext,
  supervisor: Supervisor,
  locks: ProjectLocks,
  actor: Actor,
  projectId: string,
  input: { task: string; assistant?: string | undefined },
  traceId: string | undefined,
): Promise<CreateSandboxResult> {
  if (!(await actorCanSee(ctx, actor, projectId))) return { kind: "not_found" };
  // 清单 2026-12-02 T-0067 起从库读（规格 A-07 勘误）；没点名用默认那条。
  const assistants = await ctx.deps.repo.listAll(ctx.deps.db);
  if (input.assistant !== undefined && !assistants.some((a) => a.id === input.assistant)) {
    return { kind: "assistant_unknown" };
  }
  const assistant = findAssistant(assistants, input.assistant);
  // 可用性的核不起子进程（A-07）；不可用 409，git 都不跑（设计 04「沙盒与合入」）。
  if (assistant === undefined || !(await isAssistantAvailable(ctx.deps, assistant))) {
    return { kind: "assistant_unavailable" };
  }
  return locks.run(projectId, async () => {
    // 幂等与续挂（A-46）：在役的同名沙盒回 200；已合入未废弃的还占着名字，409。
    const existing = await ctx.deps.repo.findActiveByTask(ctx.deps.db, projectId, input.task);
    if (existing !== undefined) {
      if (existing.mergedAt !== null) return { kind: "name_taken" as const };
      await reattachWorktree(ctx, existing);
      return { kind: "existing" as const, view: await describeSandbox(ctx, existing) };
    }
    // 配额（A-45）：建之前查，数的是在役的（没合入、没废弃）；已合入的不占位。
    const running = await ctx.deps.repo.countRunningSandboxes(ctx.deps.db, projectId);
    if (running >= ctx.deps.sandboxQuota) return { kind: "quota_exceeded" as const };

    const repoPath = ctx.deps.projectRepoPath(projectId);
    const dir = sandboxWorktreeDir(ctx.deps.projectsRoot, projectId, input.task);
    const branch = sandboxBranch(input.task);
    // 基线是默认分支当时的提交（A-44）；备料失败按 500 走（日志里有原因，A-06），不回业务码。
    let baseCommit: string;
    try {
      const { stdout } = await ctx.deps.git.run(
        ["rev-parse", `refs/heads/${DEFAULT_BRANCH}`],
        repoPath,
      );
      baseCommit = stdout.trim();
      await mkdir(dirname(dir), { recursive: true });
      await ctx.deps.git.run(
        ["worktree", "add", "-b", branch, dir, `refs/heads/${DEFAULT_BRANCH}`],
        repoPath,
      );
    } catch (err: unknown) {
      ctx.deps.log.error({ projectId, requestId: traceId, err }, "沙盒的工作树没有建起来");
      throw err;
    }

    const sandboxId = randomUUID();
    const sessionId = randomUUID();
    const at = ctx.now();
    // 创建人：人是本人，平台是空（Q-19）。事件与拉起链上的操作者另算：平台替人建的带上那个人。
    const createdById = isPlatform(actor) ? null : actor.id;
    const operator = operatorOf(actor);
    try {
      const written = await ctx.deps.db.transaction(async (tx) => {
        const inserted = await ctx.deps.repo.insertSandbox(tx, {
          id: sandboxId,
          projectId,
          task: input.task,
          branch,
          sessionId,
          baseCommit,
          mergeCommit: null,
          createdById,
          createdAt: at,
          mergedAt: null,
          discardedAt: null,
          lastConflictAt: null,
        });
        const session = await insertSessionInTx(
          ctx,
          tx,
          {
            id: sessionId,
            projectId,
            kind: "sandbox",
            name: input.task,
            assistant: assistant.id,
            createdById,
            sandboxId,
          },
          traceId,
          operator,
        );
        await ctx.emit(
          tx,
          SANDBOX_CREATED,
          sandboxId,
          {
            sandboxId,
            projectId,
            task: input.task,
            branch,
            baseCommit,
            ...actorIdField(operator),
          },
          traceId,
        );
        return { inserted, session };
      });
      // 踢进程在锁外（事务已落，锁不再挡人）。拉不起来不影响 201：会话是 stopped，人可以再启动。
      const outcome = await launchPreparedSession(
        ctx,
        supervisor,
        written.session,
        // 平台建的动因是 queue（队列派发）；人建的是 person。
        isPlatform(actor) ? "queue" : "person",
        operator,
        traceId,
      );
      if (outcome === "failed" || outcome === "unavailable") {
        ctx.deps.log.warn({ sandboxId, outcome }, "沙盒的代理没有跟着拉起来");
      }
      return { kind: "created" as const, view: await describeSandbox(ctx, written.inserted) };
    } catch (err: unknown) {
      // 事务失败（含并发同任务的输家撞唯一索引）：一行不落，盘上的枝叶也跟着退场——要么成、要么没发生。
      if (isUniqueViolation(err)) {
        const winner = await ctx.deps.repo.findActiveByTask(ctx.deps.db, projectId, input.task);
        if (winner !== undefined) {
          await cleanupBranchAndWorktree(ctx, projectId, input.task, branch);
          return { kind: "existing" as const, view: await describeSandbox(ctx, winner) };
        }
      }
      await cleanupBranchAndWorktree(ctx, projectId, input.task, branch);
      throw err;
    }
  });
}

/** 摘任务工作树、删任务分支（建沙盒的事务失败退场与废弃共用；尽力而为，失败记日志）。 */
async function cleanupBranchAndWorktree(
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

/**
 * 强制闸的清点（A-58）：未合入的提交数从裸仓数（分支在不在工作树都一样——旧系统目录不在就跳过检查是个洞）；
 * 工作树里有没有没提交的改动（目录不在就没有）。废弃在强杀前后各数一遍，两遍同这一个函数。
 */
async function countUnmerged(
  ctx: SessionsContext,
  projectId: string,
  row: SandboxRow,
): Promise<{ commits: number; dirty: boolean }> {
  let commits = 0;
  try {
    const { stdout } = await ctx.deps.git.run(
      ["rev-list", "--count", `refs/heads/${DEFAULT_BRANCH}..refs/heads/${row.branch}`],
      ctx.deps.projectRepoPath(projectId),
    );
    commits = Number(stdout.trim()) || 0;
  } catch {
    commits = 0; // 分支已经不在了：没有未合入的提交可数。
  }
  let dirty = false;
  const dir = sandboxWorktreeDir(ctx.deps.projectsRoot, projectId, row.task);
  if (await dirExists(dir)) {
    try {
      const { stdout } = await ctx.deps.git.run(["status", "--porcelain"], dir);
      dirty = stdout.trim() !== "";
    } catch {
      dirty = true; // 数不出来按有改动算：宁可贵一手 force，不可悄悄吞掉别人的工作。
    }
  }
  return { commits, dirty };
}

/**
 * 废弃（A-57、A-58）：工程锁 → 已废弃的直接 200（幂等）→ **先判闸 → 再强杀 → 杀完再数一遍** →
 * 摘树、删分支 → 事务记 discarded_at + 发 sandbox.discarded + 连带收起它的会话。git 在事务前：摘了的树无法复活，失败就停在那里。
 *
 * 2026-11-30 改次序（第 5 片审查 D-05）：被强制闸拦下的废弃不留副作用。
 * - **先判闸**：有未合入提交或未提交改动、又没点强制，直接回 unmerged——会话进程、沙盒、分支一动不动。
 *   旧次序是先强杀再查闸：人只是点了「废弃」并被拦下、并没打算强制，代理却已经死了，在跑的任务被拍成「会话被停掉了」。
 * - **再强杀**（设计 04 裁决 3：终点动作不留宽限，当场强杀、5 秒封顶）。强杀仍在摘树之前，裁决要防的
 *   「代理往正在被摘的目录里写」不破。
 * - **杀完再数一遍，以这一遍为准**（事件里的 unmergedCommits、回 unmerged 时的数）：强杀前那一瞬间代理恰好又提交了
 *   或改了东西、而人没点强制，这时不摘树、不删分支，照旧回 unmerged（会话已经停了，东西都在）。
 *   点了强制的跳过第一遍（它的结果不被用），强杀后那一遍只为写事件。
 * - 队列那头同一条规矩：队列收场处置沙盒从不带强制（规格 Q-36），「有东西的留给人」的那些从此不再被停掉会话。
 *
 * 2026-11-29 第 5 片加盖：收 Actor。平台调用方废弃的（队列收场、死工位回收）停会话的原因照旧是 platform，
 * 事件不带 actorId。队列永不带强制：这里的强制闸就是「有没有东西可看」的判据（设计 05「模块边界」）。
 */
export async function discardSandbox(
  ctx: SessionsContext,
  supervisor: Supervisor,
  locks: ProjectLocks,
  actor: Actor,
  projectId: string,
  sandboxId: string,
  input: { force?: boolean | undefined },
  traceId: string | undefined,
): Promise<DiscardResult> {
  if (!(await actorCanSee(ctx, actor, projectId))) return { kind: "not_found" };
  const row = await ctx.deps.repo.findSandboxById(ctx.deps.db, sandboxId);
  if (row === undefined || row.projectId !== projectId) return { kind: "not_found" };
  return locks.run(projectId, async () => {
    // 幂等（A-57 的另一头：废弃之后名字可以再用，重复的废弃不算错）。
    if (row.discardedAt !== null) return { kind: "ok" as const };

    // ① 先判闸（A-58）：有东西可看又没点强制，什么都还没动，直接回。
    const forced = input.force === true;
    if (!forced) {
      const before = await countUnmerged(ctx, projectId, row);
      if (before.commits > 0 || before.dirty) {
        return { kind: "unmerged" as const, commits: before.commits, dirty: before.dirty };
      }
    }

    // ② 再强杀（设计 04 裁决 3：终点动作不留宽限，当场强杀、5 秒封顶）。
    const live = supervisor.requestStop({
      sessionId: row.sessionId,
      reason: "platform",
      ...(isPlatform(actor) ? {} : { actorId: actor.id }),
      traceId,
      graceMs: 0,
    });
    if (live && !(await supervisor.awaitExit(row.sessionId, DISCARD_KILL_MS))) {
      ctx.deps.log.error(
        { sandboxId: row.id, requestId: traceId },
        "沙盒的代理 5 秒内没有死透，照收",
      );
    }
    const session = await ctx.deps.repo.findSessionById(ctx.deps.db, row.sessionId);
    if (!live && session !== undefined && session.status !== "stopped") {
      // 没有在册的进程但库里还挂着 starting/running（重启后的残状态）：按平台收场记。
      await ctx.deps.repo.updateSession(ctx.deps.db, row.sessionId, {
        status: "stopped",
        working: false,
        lastExitAt: ctx.now(),
        lastExitReason: "platform",
      });
    }

    // ③ 杀完再数一遍，以这一遍为准：强杀前那一瞬间代理恰好留下了东西、人又没点强制——不摘树、不删分支。
    const after = await countUnmerged(ctx, projectId, row);
    if (!forced && (after.commits > 0 || after.dirty)) {
      ctx.deps.log.info?.(
        { sandboxId: row.id, requestId: traceId, commits: after.commits, dirty: after.dirty },
        "废弃时强杀之后清点出东西，没点强制：不摘树、不删分支，回 unmerged",
      );
      return { kind: "unmerged" as const, commits: after.commits, dirty: after.dirty };
    }

    // ④ 摘树、删分支、记账、发事件，连带收起它的会话（A-57 勘误、A-77，2026-12-01 T-0065）。
    await cleanupBranchAndWorktree(ctx, projectId, row.task, row.branch);
    await ctx.deps.db.transaction(async (tx) => {
      await ctx.deps.repo.updateSandbox(tx, row.id, { discardedAt: ctx.now() });
      await ctx.emit(
        tx,
        SANDBOX_DISCARDED,
        row.id,
        {
          sandboxId: row.id,
          projectId,
          task: row.task,
          unmergedCommits: after.commits,
          forced,
          ...actorIdField(operatorOf(actor)),
        },
        traceId,
      );
      // 同一次请求、同一个事务里把沙盒会话收起：带不带强制都一样；事件里的操作者是点废弃的人。
      // 在役的（含已合入没废弃的）不收——它的会话还在清单里，等人废弃（A-77）。
      await archiveSessionInTx(ctx, tx, row.sessionId, operatorOf(actor), traceId);
    });
    return { kind: "ok" as const };
  });
}

/**
 * 清残对账（A-59）：平台启动时按有沙盒的工程逐个跑 worktree prune（手工删目录的残登记清掉，
 * 记录在目录不在的沙盒在清单里自然显成 missing）、删 .merge/ 下的残留临时树、删空的项目目录。
 * 不是路由（设计 04 裁决 6）。组合根在迁移之后、听端口之前调。
 */
export async function reconcileSandboxes(ctx: SessionsContext): Promise<void> {
  const projectIds = await ctx.deps.repo.listProjectsWithSandboxes(ctx.deps.db);
  for (const projectId of projectIds) {
    await ctx.deps.git
      .run(["worktree", "prune"], ctx.deps.projectRepoPath(projectId))
      .catch((err: unknown) => {
        ctx.deps.log.warn({ projectId, err }, "沙盒的 worktree prune 没有跑成");
      });
    const projectRoot = join(ctx.deps.projectsRoot, ".sandboxes", projectId);
    if (await dirExists(projectRoot)) {
      const left = await readdir(projectRoot);
      if (left.length === 0) {
        await rm(projectRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
  // 残留的合入临时树整个端掉（设计 04 清残：.merge/ 下的都删）；合入按需重建父目录。
  await rm(mergeTempDir(ctx.deps.projectsRoot, ""), { recursive: true, force: true }).catch(
    () => undefined,
  );
}
