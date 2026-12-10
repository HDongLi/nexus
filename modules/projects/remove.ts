import { isForeignKeyViolation } from "@nexus/db";
import { DELETE_BLOCKERS, type DeleteBlocker } from "./codes.ts";
import { PROJECT_DELETED } from "./events.ts";
import {
  type Caller,
  type DeleteCounts,
  type ProjectsContext,
  type RemoveProjectResult,
} from "./shared.ts";

/**
 * 删除（规格 P-39 到 P-44，设计 08「用例的次序」，2026-12-02）：校验在路由那一层；这里依次看
 * 看不看得见、能不能删、有没有挡着的，然后一个事务删记录、发事件，提交之后才动磁盘。
 * 不替别的模块做事：不结束会话、不废弃沙盒、不发远端命令（规格 P-47）——挡着的情形回 409，让人先处理。
 */

/** 五个数翻成 reasons（规格 P-41）：大于零的各翻成自己的码，按表里的次序，不重复。纯函数。 */
export function blockersOf(counts: DeleteCounts): DeleteBlocker[] {
  const present: Record<DeleteBlocker, boolean> = {
    session_running: counts.runningSessions > 0,
    sandbox_active: counts.activeSandboxes > 0,
    task_open: counts.openTasks > 0,
    binding_enabled: counts.enabledBindings > 0,
    release_in_flight: counts.runningReleases > 0,
  };
  return DELETE_BLOCKERS.filter((reason) => present[reason]);
}

/**
 * 三句查询并行问（设计 08 第 4 步）：任何一句抛错就往上抛（500）——问不出来不能说「不挡」。
 * 两句可见性读、五句计数都不进下面的事务，用的是各自的连接。
 */
async function countsOf(ctx: ProjectsContext, projectId: string): Promise<DeleteCounts> {
  const { sessions, bindings, tasks } = ctx.deps.deletionChecks;
  const [bySessions, byBindings, byTasks] = await Promise.all([
    sessions(projectId),
    bindings(projectId),
    tasks(projectId),
  ]);
  return {
    runningSessions: bySessions.runningSessions,
    activeSandboxes: bySessions.activeSandboxes,
    enabledBindings: byBindings.enabledBindings,
    runningReleases: byBindings.runningReleases,
    openTasks: byTasks.openTasks,
  };
}

/**
 * 事务里的一条删除（设计 08 第 5 步，规格 P-42、P-44）：`DELETE … RETURNING id`，可见性关系和停用的绑定由
 * `ON DELETE CASCADE` 跟着走；同一个事务里发 `projects.project.deleted`。回 0 行是查完到删完之间被别人删了。
 * 库拒绝引用约束时翻成 blocked、reasons 恰是 release_in_flight：改完约束之后这条路上还能拒绝的只剩
 * `deploy_releases.occupied_binding_id`（在途的发布占着一条就要被级联删掉的绑定）——第 4 步刚说完「没有」、
 * 事务之前有人发起了的那种窄情形。别的原因往上抛。
 */
async function deleteRecord(
  ctx: ProjectsContext,
  record: { id: string; slug: string },
  actorId: string,
  traceId: string | undefined,
): Promise<"ok" | "gone" | "refused"> {
  try {
    return await ctx.deps.db.transaction(async (tx) => {
      if (!(await ctx.deps.repo.delete(tx, record.id))) return "gone" as const;
      await ctx.emit(
        tx,
        PROJECT_DELETED,
        record.id,
        { projectId: record.id, slug: record.slug, actorId },
        traceId,
      );
      return "ok" as const;
    });
  } catch (err) {
    if (isForeignKeyViolation(err)) return "refused";
    throw err;
  }
}

export async function remove(
  ctx: ProjectsContext,
  caller: Caller,
  id: string,
  traceId: string | undefined,
): Promise<RemoveProjectResult> {
  const { deps } = ctx;
  // 2. 看不看得见：走研发编辑范围 editScope（排除 viewer 生产访问权，2026-12-10 T-0115）；看不见和不存在回得一样（规格 P-11、P-39）。
  const record = await deps.repo.visibleById(deps.db, id, ctx.editScope(caller));
  if (record === undefined) return { kind: "not_found" };
  // 3. 能不能删（2026-12-10 T-0115 E1-S4）：仅系统管理员或本工程管理员；先 404 后 403，旁人探不出「存在但看不见」的工程（P-11）。
  if (!caller.isAdmin && !(await deps.repo.hasMemberRole(deps.db, id, caller.id, "admin"))) {
    return { kind: "forbidden" };
  }

  // 4. 有没有挡着的：这时什么都没动。
  const reasons = blockersOf(await countsOf(ctx, id));
  if (reasons.length > 0) return { kind: "blocked", reasons };

  // 5. 事务；6. 提交之后才动磁盘。
  const deleted = await deleteRecord(ctx, record, caller.id, traceId);
  if (deleted === "gone") return { kind: "not_found" };
  if (deleted === "refused") return { kind: "blocked", reasons: ["release_in_flight"] };
  await ctx.erase(id, traceId);
  return { kind: "ok" };
}
