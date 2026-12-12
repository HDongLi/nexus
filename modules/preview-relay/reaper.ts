import type { TimerHandle } from "@nexus/timers";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { INSTANCE_STOPPED } from "./events.ts";
import { FORCE_KILL_WAIT_MS } from "./process.ts";
import {
  closeAllWs,
  drainHandleResources,
  releaseHandlePort,
  stopProjectInstance,
  type InstanceHandle,
  type SupervisorRuntime,
} from "./supervisor-types.ts";

/**
 * 预览空闲清扫、删工程孤儿回收、启动对账与优雅关停（PR-15、PR-16，设计 D2，2026-12-07；2026-12-10 加固）。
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

  const reapDeletedProjectHandle = async (
    projectId: string,
    expected: InstanceHandle,
  ): Promise<void> => {
    const claimed = await projectLocks.run(projectId, async () => {
      if (handles.get(projectId) !== expected || expected.stopping) return false;
      expected.stopping = true;
      expected.status = "stopping";
      expected.phase = "stopping";
      closeAllWs(expected);
      expected.abortController.abort();
      return true;
    });
    if (!claimed) return;

    await drainHandleResources(
      expected,
      deps.tuning.stopGraceMs,
      undefined,
      runtime.isShuttingDown() ? undefined : deps.portPool,
    );

    await projectLocks.run(projectId, async () => {
      try {
        await rm(join(deps.previewRoot, projectId), { recursive: true, force: true }).catch(
          () => undefined,
        );
        if (!runtime.isShuttingDown()) {
          await ctx.emit(undefined, INSTANCE_STOPPED, projectId, {
            projectId,
            slug: expected.slug,
            reason: "project_deleted",
          });
        }
      } finally {
        releaseHandlePort(deps, expected);
        if (handles.get(projectId) === expected) handles.delete(projectId);
        expected.resolveDone();
      }
    });
  };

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
          await reapDeletedProjectHandle(projectId, handle);
          continue;
        }
        if (handle.status !== "running") continue;
        const idleMs = now.getTime() - handle.lastActiveAt.getTime();
        if (idleMs >= deps.tuning.idleTimeoutMs) {
          await stopProjectInstance(runtime, {
            projectId,
            slug: handle.slug,
            reason: "idle_timeout",
            guard: (cur) =>
              cur === handle &&
              cur.status === "running" &&
              ctx.now().getTime() - cur.lastActiveAt.getTime() >= deps.tuning.idleTimeoutMs,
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

      // 2026-12-10 PR-10/16 修复：分层切分 SIGTERM 宽限与关停总超时帽，为拒退进程留足 SIGKILL 强杀与收尾余量，
      // 缺省 5s 配置下 SIGTERM 3s + SIGKILL 1.8s <= 5s 总帽；快测小宽限下保留 FORCE_KILL_WAIT_MS 防慢 CI 抖动。
      const rawGrace = deps.tuning.stopGraceMs;
      const termGraceMs =
        rawGrace >= 1_000 ? Math.max(500, rawGrace - FORCE_KILL_WAIT_MS) : Math.max(20, rawGrace);
      const forceWaitMs =
        rawGrace >= 1_000 ? Math.max(300, rawGrace - termGraceMs - 200) : FORCE_KILL_WAIT_MS;
      const capMs = rawGrace >= 1_000 ? rawGrace : termGraceMs + forceWaitMs + 300;

      for (const handle of active) {
        handle.stopping = true;
        closeAllWs(handle);
      }
      const stopAll = Promise.all(
        active.map(async (handle) => {
          await drainHandleResources(handle, termGraceMs, forceWaitMs);
          await projectLocks.run(handle.projectId, async () => undefined);
          releaseHandlePort(deps, handle);
          handle.resolveDone();
        }),
      );
      let capTimer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, capMs);
        capTimer.unref();
      });
      await Promise.race([stopAll, cap]);
      if (capTimer !== undefined) clearTimeout(capTimer);
      for (const handle of active) {
        releaseHandlePort(deps, handle);
        handle.resolveDone();
      }
    },
  };
}
