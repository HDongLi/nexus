import type { TimerHandle } from "@nexus/timers";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { INSTANCE_STOPPED } from "./events.ts";
import { closeAllWs, stopHandleLocked, type SupervisorRuntime } from "./supervisor-types.ts";

/**
 * 预览空闲清扫、删工程孤儿回收、启动对账与优雅关停（PR-15、PR-16，设计 D2，2026-12-07）。
 */

export interface ReaperController {
  reconcileAtBoot(): Promise<void>;
  startReaper(): void;
  reapOnce(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createReaperController(runtime: SupervisorRuntime): ReaperController {
  const { ctx, handles, projectLocks } = runtime;
  const { deps } = ctx;
  let reaperTimer: TimerHandle | undefined;
  let reaping = false;

  const reapOnce = async (): Promise<void> => {
    if (reaping || runtime.isShuttingDown()) return;
    reaping = true;
    try {
      const now = ctx.now();
      for (const [projectId, handle] of Array.from(handles.entries())) {
        if (handle.stopping) continue;
        const row = await deps.repo.findByProjectId(deps.db, projectId);
        // 工程已被删除（ON DELETE CASCADE 清掉了行）：强杀残留进程、释放端口并删磁盘目录（PR-16）。
        if (row === undefined) {
          await projectLocks.run(projectId, async () => {
            if (handles.get(projectId) !== handle || handle.stopping) return;
            handle.stopping = true;
            closeAllWs(handle);
            handle.abortController.abort();
            if (handle.process !== undefined) {
              await handle.process.stop(deps.tuning.stopGraceMs).catch(() => undefined);
            }
            await handle.pipelineDone.catch(() => undefined);
            deps.portPool.release(handle.port);
            handles.delete(projectId);
            await rm(join(deps.previewRoot, projectId), { recursive: true, force: true }).catch(
              () => undefined,
            );
            await ctx.emit(undefined, INSTANCE_STOPPED, projectId, {
              projectId,
              slug: handle.slug,
              reason: "project_deleted",
            });
          });
          continue;
        }
        if (handle.status !== "running") continue;
        const idleMs = now.getTime() - handle.lastActiveAt.getTime();
        if (idleMs >= deps.tuning.idleTimeoutMs) {
          await projectLocks.run(projectId, async () => {
            if (
              handles.get(projectId) !== handle ||
              handle.stopping ||
              handle.status !== "running"
            ) {
              return;
            }
            if (ctx.now().getTime() - handle.lastActiveAt.getTime() < deps.tuning.idleTimeoutMs) {
              return;
            }
            await stopHandleLocked(
              runtime,
              projectId,
              handle.slug,
              "idle_timeout",
              undefined,
              undefined,
            );
          });
        } else if (handle.lastActiveAt.getTime() > handle.lastPersistedActiveAt.getTime()) {
          handle.lastPersistedActiveAt = handle.lastActiveAt;
          await deps.repo
            .touchLastActive(deps.db, projectId, handle.lastActiveAt)
            .catch(() => undefined);
        }
      }
    } finally {
      reaping = false;
    }
  };

  const scheduleReaper = (): void => {
    if (runtime.isShuttingDown()) return;
    reaperTimer = deps.timers.set(() => {
      void reapOnce()
        .catch((err: unknown) => {
          deps.log.error({ err }, "预览空闲清扫这一轮没有跑完");
        })
        .finally(scheduleReaper);
    }, deps.tuning.reapIntervalMs);
  };

  return {
    async reconcileAtBoot() {
      const stale = await deps.repo.listInStatuses(deps.db, ["starting", "running", "stopping"]);
      for (const row of stale) {
        const slug = (await deps.projects.slugOf(row.projectId)) ?? "";
        const now = ctx.now();
        await deps.db.transaction(async (tx) => {
          await deps.repo.markStopped(tx, row.projectId, {
            stopReason: "platform_restart",
            stoppedAt: now,
            updatedAt: now,
          });
          await ctx.emit(tx, INSTANCE_STOPPED, row.projectId, {
            projectId: row.projectId,
            slug,
            reason: "platform_restart",
          });
        });
      }
      // 异步清理 PREVIEW_ROOT 下各工程的孤儿 runs/ 临时目录，保留 data/ 与 preview.log（PR-16）。
      const dirs = await readdir(deps.previewRoot).catch(() => [] as string[]);
      for (const name of dirs) {
        await rm(join(deps.previewRoot, name, "runs"), { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    },

    startReaper() {
      if (reaperTimer !== undefined || runtime.isShuttingDown()) return;
      scheduleReaper();
    },

    reapOnce,

    async shutdown() {
      runtime.setShuttingDown();
      if (reaperTimer !== undefined) {
        deps.timers.clear(reaperTimer);
        reaperTimer = undefined;
      }
      const active = [...handles.values()];
      handles.clear();
      for (const handle of active) {
        handle.stopping = true;
        closeAllWs(handle);
        handle.abortController.abort();
      }
      const stopAll = Promise.all(
        active.map(async (handle) => {
          if (handle.process !== undefined) {
            await handle.process.stop(deps.tuning.stopGraceMs).catch(() => undefined);
          }
          await handle.pipelineDone.catch(() => undefined);
          deps.portPool.release(handle.port);
        }),
      );
      let capTimer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, deps.tuning.stopGraceMs);
        capTimer.unref();
      });
      await Promise.race([stopAll, cap]);
      if (capTimer !== undefined) clearTimeout(capTimer);
    },
  };
}
