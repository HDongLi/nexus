import { INSTANCE_FAILED, INSTANCE_STARTED, INSTANCE_STOPPED } from "./events.ts";
import { runStartupPipeline } from "./pipeline.ts";
import {
  closeAllWs,
  releaseHandlePort,
  type InstanceHandle,
  type LaunchRequest,
  type SupervisorRuntime,
} from "./supervisor-types.ts";

/**
 * 监管器后台启动管线与终态回调托管（铁律 8：从 supervisor.ts 拆出保持单文件 ≤ 400 行，2026-12-10）。
 * 1. 若存在原地重启的上一代句柄（priorHandle），严格等其 done 落定出册后再起新管线（AGENTS.md Linux 铁律）；
 * 2. onPhase / onRunning / onFailed / proc.exited 均在 projectLocks 内完成终态互斥与原子写库出册（PR-08）。
 */
export function attachHandlePipeline(
  runtime: SupervisorRuntime,
  req: LaunchRequest,
  handle: InstanceHandle,
  priorDrain: Promise<void> | undefined,
): void {
  const { ctx, handles, projectLocks } = runtime;
  const { deps } = ctx;

  handle.pipelineDone = (async () => {
    if (priorDrain !== undefined && handle.priorHandle !== undefined) {
      const old = handle.priorHandle;
      await priorDrain;
      await old.done;
      handle.priorHandle = undefined;
    }
    if (runtime.isShuttingDown() || handle.stopping || handle.abortController.signal.aborted) {
      return;
    }

    await runStartupPipeline(ctx, {
      projectId: req.projectId,
      slug: req.slug,
      commit: req.commit,
      port: handle.port,
      declaration: req.declaration,
      signal: handle.abortController.signal,
      traceId: req.traceId,
      async onPhase(phase) {
        await projectLocks.run(req.projectId, async () => {
          if (
            runtime.isShuttingDown() ||
            handle.stopping ||
            handle.status !== "starting" ||
            handles.get(req.projectId) !== handle
          ) {
            return;
          }
          handle.phase = phase;
          await deps.repo
            .updatePhase(deps.db, req.projectId, phase, ctx.now())
            .catch(() => undefined);
        });
      },
      onProcess(proc) {
        handle.process = proc;
      },
      async onRunning(_runDir, proc) {
        const activated = await projectLocks.run(req.projectId, async () => {
          if (
            runtime.isShuttingDown() ||
            handle.stopping ||
            handles.get(req.projectId) !== handle
          ) {
            return false;
          }
          const readyAt = ctx.now();
          const durationMs = Math.max(0, Math.round(readyAt.getTime() - handle.startedAtMs));
          handle.status = "running";
          handle.phase = "healthy";
          handle.lastActiveAt = readyAt;
          handle.lastPersistedActiveAt = readyAt;
          await deps.db.transaction(async (tx) => {
            await deps.repo.markRunning(tx, req.projectId, {
              commit: req.commit,
              startedAt: readyAt,
              lastActiveAt: readyAt,
              updatedAt: readyAt,
            });
            await ctx.emit(
              tx,
              INSTANCE_STARTED,
              req.projectId,
              {
                projectId: req.projectId,
                slug: req.slug,
                targetKind: req.targetKind,
                sandboxId: req.sandboxId,
                commit: req.commit,
                durationMs,
                actorId: req.actorId,
              },
              req.traceId,
            );
          });
          return true;
        });

        if (!activated) {
          await proc.stop(deps.tuning.stopGraceMs).catch(() => undefined);
          return;
        }

        // 运行后意外退出：等管线末尾旧运行目录清扫一并落定后，在工程锁内原子回收端口与状态。
        void proc.exited.then(async () => {
          if (
            runtime.isShuttingDown() ||
            handle.stopping ||
            handles.get(req.projectId) !== handle
          ) {
            return;
          }
          await handle.pipelineDone.catch(() => undefined);
          // 2026-12-12 Linux CI #131：主进程自行退出时连带排空同进程组残余子孙并确认端口释放，再入锁出册。
          await proc.stop(200, 500).catch(() => undefined);
          if (!runtime.isShuttingDown()) {
            await deps.portPool.waitUntilBindable?.(handle.port, 500);
          }
          await projectLocks.run(req.projectId, async () => {
            if (
              runtime.isShuttingDown() ||
              handle.stopping ||
              handles.get(req.projectId) !== handle
            ) {
              return;
            }
            handle.stopping = true;
            handle.status = "stopping";
            closeAllWs(handle);
            try {
              const at = ctx.now();
              const stillThere = await deps.repo.findByProjectId(deps.db, req.projectId);
              if (stillThere !== undefined) {
                await deps.db.transaction(async (tx) => {
                  await deps.repo.markStopped(tx, req.projectId, {
                    stopReason: "process_exit",
                    stoppedAt: at,
                    updatedAt: at,
                  });
                  await ctx.emit(tx, INSTANCE_STOPPED, req.projectId, {
                    projectId: req.projectId,
                    slug: req.slug,
                    reason: "process_exit",
                  });
                });
              }
            } finally {
              releaseHandlePort(deps, handle);
              if (handles.get(req.projectId) === handle) handles.delete(req.projectId);
              handle.resolveDone();
            }
          });
        });
      },
      async onFailed(phase, reason, err) {
        await projectLocks.run(req.projectId, async () => {
          if (
            runtime.isShuttingDown() ||
            handle.stopping ||
            handles.get(req.projectId) !== handle
          ) {
            return;
          }
          handle.stopping = true;
          handle.status = "stopping";
          closeAllWs(handle);
          if (err !== undefined) {
            deps.log.error(
              { requestId: req.traceId, projectId: req.projectId, slug: req.slug, phase, err },
              "预览启动管线失败",
            );
          } else {
            deps.log.warn(
              { requestId: req.traceId, projectId: req.projectId, slug: req.slug, phase, reason },
              "预览启动管线未就绪",
            );
          }
          try {
            const at = ctx.now();
            const stillThere = await deps.repo.findByProjectId(deps.db, req.projectId);
            if (stillThere !== undefined) {
              await deps.db.transaction(async (tx) => {
                await deps.repo.markFailed(tx, req.projectId, {
                  phase,
                  failureReason: reason,
                  stoppedAt: at,
                  updatedAt: at,
                });
                await ctx.emit(
                  tx,
                  INSTANCE_FAILED,
                  req.projectId,
                  {
                    projectId: req.projectId,
                    slug: req.slug,
                    phase,
                    reason,
                    actorId: req.actorId,
                  },
                  req.traceId,
                );
              });
            }
          } finally {
            releaseHandlePort(deps, handle);
            if (handles.get(req.projectId) === handle) handles.delete(req.projectId);
            handle.resolveDone();
          }
        });
      },
    });
  })().catch((err: unknown) => {
    deps.log.error({ projectId: req.projectId, err }, "预览启动管线未捕获异常");
  });
}
