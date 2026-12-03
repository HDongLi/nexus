import { ExecutorError } from "@nexus/servers";
import { DEFAULT_BRANCH, readCommit, readDeclaration, type CommitInfo } from "./declaration.ts";
import type { BindingRow } from "./repo.ts";
import { isUnreachableFamily } from "./sentences.ts";
import { LIMITS, type DeployContext } from "./shared.ts";
import type { PreflightReason } from "./schemas.ts";

/**
 * 预检（规格 RL-35；设计 06b「预检」，2026-11-30）：人、自动、回退发起之前都走它，不改任何东西。
 * 原因码八种，按下面的次序判；几个同时在时 reasons 的第一个就是发起要回的那个码。
 * 第八种 data_job_in_flight（2026-12-03 T-0089，设计 09）：这个工程有在跑的数据工单就不发——发布重启工程进程会打断它；
 * 只数在跑的，排队和收件中的不拦。问数据工单模块的一句只读查询经组合根接进来，这里不读工单表。
 *
 * 远端只有一条命令：true，10 秒超时（裁决第 1、4 题）。待执行的迁移不在远端问——平台这边用 git 算预告：
 * 目标提交和这台发成的提交之间、声明里迁移目录下新增、改动、改名的文件；第一次发布是目标提交里这个目录下的全部。
 * 它只是给人看的预告，不决定迁移那一步走不走（真正的待执行在迁移那一步由工程自己的 list 定）。
 */

export type PreflightMode = "release" | "rollback";

export interface PreflightView {
  deployable: boolean;
  reasons: PreflightReason[];
  /** 要发的提交（回退时是目标提交）的三样；读不出是空串。 */
  commit: string;
  subject: string;
  committedAt: string;
  /** 这台服务器上发成的提交；没发成过是空串。 */
  fromCommit: string;
  /** 迁移的预告：名字的数组；声明没有迁移目录、或者 git 读不出是 null。 */
  pendingMigrations: string[] | null;
}

/** git 的输出：一行一个路径，去掉首尾空白，空的跳过，至多 LIMITS.migrationPreviewMax 个（超了截断）。纯函数。 */
export function parsePreview(stdout: string): string[] {
  const names: string[] = [];
  for (const raw of stdout.split("\n")) {
    const name = raw.trim();
    if (name !== "") names.push(name);
    if (names.length >= LIMITS.migrationPreviewMax) break;
  }
  return names;
}

/** 算预告的那条 git 命令的参数（不含 --git-dir）：第一次发布列目录下的全部，之后比两个提交。纯函数。 */
export function previewArgs(fromCommit: string, target: string, dir: string): string[] {
  return fromCommit === ""
    ? ["ls-tree", "-r", "--name-only", target, "--", dir]
    : ["diff", "--name-only", "--diff-filter=AMR", fromCommit, target, "--", dir];
}

async function previewOf(
  ctx: DeployContext,
  binding: BindingRow,
  target: string,
  dir: string,
): Promise<string[] | null> {
  const repoPath = ctx.deps.repoPathOf(binding.projectId);
  try {
    const args = previewArgs(binding.deployedCommit, target, dir);
    const output = await ctx.deps.git.run(["--git-dir", repoPath, ...args]);
    return parsePreview(output.stdout);
  } catch (err) {
    // 读不出（提交不在裸仓里、超时）是 null：预告只是给人看的，不拦发布（规格 RL-35）。
    ctx.deps.log.warn(
      { err, projectId: binding.projectId, bindingId: binding.id },
      "算迁移的预告没有成",
    );
    return null;
  }
}

/** 回退的目标提交：这条绑定最近一条成功、而提交不等于当前发成的那个的发布（规格 RL-55「不是当前这个」）。 */
async function rollbackTarget(
  ctx: DeployContext,
  binding: BindingRow,
): Promise<string | undefined> {
  const previous = await ctx.deps.repo.latestSucceeded(ctx.deps.db, {
    projectId: binding.projectId,
    serverId: binding.serverId,
    notCommit: binding.deployedCommit,
  });
  return previous?.commit;
}

async function commitOf(
  ctx: DeployContext,
  binding: BindingRow,
  ref: string,
): Promise<CommitInfo | undefined> {
  try {
    return await readCommit(ctx.deps.git, ctx.deps.repoPathOf(binding.projectId), ref);
  } catch (err) {
    ctx.deps.log.warn(
      { err, projectId: binding.projectId, bindingId: binding.id, ref },
      "读提交没有成",
    );
    return undefined;
  }
}

/**
 * 判一遍。traceId 给那一条远端命令的日志用。
 *
 * 次序：绑定停用 → 在途（发布、数据工单）→ 平台没配齐（部署钥匙、连接档案、应用根目录）→ 声明 →（回退时）没有上一版 → 连不上。
 * 本地就有原因时不再连远端：结果已经是「不能发」，再连一次只为了让 reasons 多一个码，不值一次往返（申报的偏离）。
 */
export async function evaluate(
  ctx: DeployContext,
  binding: BindingRow,
  mode: PreflightMode,
  traceId?: string | undefined,
): Promise<PreflightView> {
  const { db, repo, servers, executor } = ctx.deps;
  const reasons: PreflightReason[] = [];
  const { projectId, serverId } = binding;
  if (!binding.enabled) reasons.push("binding_disabled");
  if ((await repo.hasRunning(db, { projectId })) || (await repo.hasRunning(db, { serverId }))) {
    reasons.push("release_in_flight");
  }
  // 没接这一句（没装数据工单模块的装配）就等于没问；接了、问出来有在跑的才拦（规格 RL-38）。抛了就往上抛，不吞。
  if (ctx.deps.runningDataJobs !== undefined && (await ctx.deps.runningDataJobs(projectId)) > 0) {
    reasons.push("data_job_in_flight");
  }
  const connection = await servers.connectionOf(serverId);
  const facts = await servers.factsOf(serverId);
  if (
    !executor.configured ||
    connection === undefined ||
    facts === undefined ||
    facts.appRoot === ""
  ) {
    reasons.push("unconfigured");
  }

  let target: CommitInfo | undefined;
  let pendingMigrations: string[] | null = null;
  const previous = mode === "rollback" ? await rollbackTarget(ctx, binding) : undefined;
  if (mode === "rollback" && previous === undefined) {
    reasons.push("nothing_to_rollback");
  } else {
    target = await commitOf(ctx, binding, mode === "rollback" ? (previous ?? "") : DEFAULT_BRANCH);
    if (target === undefined) {
      // 目标提交读不出：和「提交里的声明读不出」是同一类事，按不合形（申报的偏离：设计只写了「git 读不出，原因写日志」）。
      reasons.push("declaration_invalid");
    } else {
      const declaration = await readDeclaration(
        ctx.deps.git,
        ctx.deps.repoPathOf(projectId),
        target.commit,
        (err) => ctx.deps.log.warn({ err, projectId, bindingId: binding.id }, "读部署声明没有成"),
      );
      if (!declaration.ok) reasons.push(declaration.reason);
      else if (declaration.value.migrations !== undefined) {
        pendingMigrations = await previewOf(
          ctx,
          binding,
          target.commit,
          declaration.value.migrations.dir,
        );
      }
    }
  }

  if (reasons.length === 0 && connection !== undefined) {
    try {
      await executor.run(connection, ["true"], {
        timeoutMs: ctx.deps.tuning.connectTimeoutMs,
        traceId,
      });
    } catch (err) {
      // 连不上那一族（含 10 秒内没回应）才算连不上；命令本身没跑成（true 不会）不算。
      if (err instanceof ExecutorError && isUnreachableFamily(err.kind))
        reasons.push("server_unreachable");
    }
  }

  return {
    deployable: reasons.length === 0,
    reasons,
    commit: target?.commit ?? "",
    subject: target?.subject ?? "",
    committedAt: target?.committedAt ?? "",
    fromCommit: binding.deployedCommit,
    pendingMigrations,
  };
}
