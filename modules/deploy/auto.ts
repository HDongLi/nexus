import { AUTO_BLOCKED } from "./events.ts";
import { DEFAULT_BRANCH, readCommit } from "./declaration.ts";
import type { BindingRow } from "./repo.ts";
import { startRelease, type ReleaseHooks } from "./release.ts";
import type { DeployContext } from "./shared.ts";

/**
 * 自动发布（规格 RL-53、RL-54；设计 06b「自动发布」，2026-11-30）。得知默认分支前移的两条路——合入成功那一刻的回调
 * （组合根把会话模块的 onMerged 接到 onMerged）、探测的每一轮顺带看 ahead——都进同一个 autoCheck。
 * 没有 HTTP 入口、不装钩子：裸仓的 hooks 目录仍然只有 git 自带的样例。
 */

export type AutoOutcome = "started" | "blocked" | "skipped";

/**
 * 重算一个工程的待发布：读一次默认分支的最新提交，它每条启用的绑定写 ahead（一次 git，同探测第 1 段的写法）。
 * 读不出只记日志、回 undefined：绑定停在上一轮的值。绑定建成之后也走它一次——不然新绑定要等到下一轮探测
 * 才亮「待发布」（没发成过的算不一样，规格 RL-32）。
 */
export async function refreshAhead(
  ctx: DeployContext,
  projectId: string,
): Promise<string | undefined> {
  try {
    const head = await readCommit(ctx.deps.git, ctx.deps.repoPathOf(projectId), DEFAULT_BRANCH);
    await ctx.deps.db.transaction((tx) => ctx.deps.repo.setAhead(tx, projectId, head.commit));
    return head.commit;
  } catch (err) {
    ctx.deps.log.warn({ err, projectId }, "读默认分支的最新提交没有成");
    return undefined;
  }
}

/**
 * 合入成功的回调（快路）：立刻对这个工程重算一次 ahead，再对它的绑定逐条 autoCheck。
 * 回调是「叫醒」：抛错只记日志——合入的成败不看它（规格 A-55 的口径）。组合根用 void 调它。
 */
export async function onMerged(
  ctx: DeployContext,
  projectId: string,
  hooks: ReleaseHooks,
): Promise<void> {
  // 这个工程一条绑定也没有：不读最新提交。ahead 没有可写的行，那一条 git 是白跑的——而整个应用只有一个
  // git 执行器，合入之后多出的一条命令会把别的用例里「第 k 条命令失败」的桩整体挪一位
  // （2026-11-30 集成测试实弹：第 5 片「合入失败面」收回段的 k=7..11 被挪成 8..12）。
  // 之后才建的绑定不怕漏：绑定建成本身重算一次 ahead（规格 RL-32）。
  const bindings = await ctx.deps.repo.listBindings(ctx.deps.db, { projectId });
  if (bindings.length === 0) return;
  const head = await refreshAhead(ctx, projectId);
  if (head === undefined) return;
  for (const binding of bindings) await autoCheck(ctx, binding, head, hooks);
}

/** 发 deploy.auto.blocked：同提交同绑定至多一次，靠库（IS DISTINCT FROM 回 1 行才发）。 */
async function blockAuto(
  ctx: DeployContext,
  binding: BindingRow,
  commit: string,
  reason: "declaration_missing" | "declaration_invalid",
): Promise<void> {
  await ctx.deps.db.transaction(async (tx) => {
    if (!(await ctx.deps.repo.markAutoBlocked(tx, binding.id, commit))) return;
    await ctx.emit(
      tx,
      AUTO_BLOCKED,
      binding.id,
      {
        bindingId: binding.id,
        projectId: binding.projectId,
        serverId: binding.serverId,
        commit,
        reasons: [reason],
      },
      undefined,
    );
  });
}

/**
 * 一条绑定这一轮要不要自动发：启用、开了开关、最新提交和发成的不一样、这个提交没有自动发过、也没有因声明被拦过。
 * 满足就走人间发起同一条用例（触发 auto、发起人空）。被预检拦下的分两类：在途、连不上、没配齐——这一轮跳过，
 * 下一轮再看；声明缺失或不合形——发 deploy.auto.blocked，之后这个提交不再看。
 */
export async function autoCheck(
  ctx: DeployContext,
  binding: BindingRow,
  head: string,
  hooks: ReleaseHooks,
): Promise<AutoOutcome> {
  if (!binding.enabled || !binding.autoRelease || head === binding.deployedCommit) return "skipped";
  if (head === binding.autoCommit || head === binding.autoBlockedCommit) return "skipped";
  const result = await startRelease(ctx, { binding, mode: "release", trigger: "auto" }, hooks);
  if (
    result.kind === "rejected" &&
    (result.reason === "declaration_missing" || result.reason === "declaration_invalid")
  ) {
    // 事件说的是预检实际读到的那个提交（审查 D-06，2026-12-01）：这一轮早先读的头和预检再读的可能不同，用头的话
    // 判重的键先记旧提交、下一轮再记新提交，同一个提交发两条事件，头一条还点错了提交。预检连提交都没读出时
    // （按不合形拦下的）才退回这一轮的头。
    await blockAuto(ctx, binding, result.commit === "" ? head : result.commit, result.reason);
    return "blocked";
  }
  return result.kind === "ok" ? "started" : "skipped";
}
