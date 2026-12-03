import { JOB_INTERRUPTED } from "./events.ts";
import { REBOOT_RECEIVING_SENTENCE, REBOOT_REQUEUE_SENTENCE } from "./sentences.ts";
import { removeJobDir } from "./staging.ts";
import type { DataJobsContext } from "./shared.ts";

/**
 * 启动对账（设计 09「启动对账」，2026-12-03 T-0089；规格 DJ-56）。组合根在发布模块对账之后、听端口之前调它
 * （在发布之后：在跑的发布被它记成发成之后，这里领单才看得到那条绑定）。
 *
 *   在跑    → 置回排队，原因「平台重启，重新排队」，清开始时刻和服务器；事件 interrupted（requeued）
 *   收件中  → 置失败，原因「平台重启时没收完」，事务之后删暂存里的文件；事件 interrupted（failed）
 *   排队、完成、失败、已取消 → 不动。失败的和已取消的不自动重试。
 *
 * 每条一个事务（写库和发事件同生共死）。对完清扫一轮、约下一轮，然后叫醒一拍——由组合根排（service.reconcileAtBoot）。
 */
export async function reconcileAtBoot(ctx: DataJobsContext): Promise<{ handled: number }> {
  const { db, repo, stagingRoot } = ctx.deps;
  let handled = 0;
  const running = await repo.listByStatus(db, ["running"]);
  for (const job of running) {
    const row = await db.transaction(async (tx) => {
      const updated = await repo.transition(tx, job.id, ["running"], {
        status: "queued",
        reason: REBOOT_REQUEUE_SENTENCE,
        startedAt: null,
        serverId: null,
        serverName: "",
      });
      if (updated !== undefined) {
        await ctx.emit(
          tx,
          JOB_INTERRUPTED,
          updated.id,
          {
            dataJobId: updated.id,
            projectId: updated.projectId,
            kind: updated.kind,
            outcome: "requeued",
          },
          undefined,
        );
      }
      return updated;
    });
    if (row !== undefined) handled += 1;
  }
  const receiving = await repo.listByStatus(db, ["receiving"]);
  for (const job of receiving) {
    const row = await db.transaction(async (tx) => {
      const updated = await repo.transition(tx, job.id, ["receiving"], {
        status: "failed",
        reason: REBOOT_RECEIVING_SENTENCE,
        finishedAt: ctx.now(),
      });
      if (updated !== undefined) {
        await ctx.emit(
          tx,
          JOB_INTERRUPTED,
          updated.id,
          {
            dataJobId: updated.id,
            projectId: updated.projectId,
            kind: updated.kind,
            outcome: "failed",
          },
          undefined,
        );
      }
      return updated;
    });
    if (row !== undefined) {
      handled += 1;
      await removeJobDir(stagingRoot, job.id);
    }
  }
  return { handled };
}
