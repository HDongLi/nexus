import { isUniqueViolation } from "@nexus/db";
import { createProjectLocks } from "@nexus/sessions";
import {
  INSTANCE_FAILED,
  INSTANCE_STARTED,
  INSTANCE_STARTING,
  INSTANCE_STOPPED,
  type ActiveStopReason,
} from "./events.ts";
import { runStartupPipeline } from "./pipeline.ts";
import { createReaperController } from "./reaper.ts";
import type { PreviewInstanceRecord } from "./repo.ts";
import type { PreviewRelayContext } from "./shared.ts";
import {
  closeAllWs,
  countActiveHandles,
  stopHandleLocked,
  type InstanceHandle,
  type LaunchRequest,
  type LaunchResult,
  type PreviewSupervisor,
  type StopResult,
  type SupervisorRuntime,
} from "./supervisor-types.ts";

/**
 * 服务端预览实例监管器（PR-07..PR-11、PR-15、PR-16，设计 D2，2026-12-07）。
 * 负责单工程单飞互斥、全局并发上限、端口池原子预留、后台启动管线托管、活动续命与 WS 连接登记。
 */

export type {
  ActivePreviewTarget,
  LaunchRequest,
  LaunchResult,
  PreviewSupervisor,
  StopResult,
} from "./supervisor-types.ts";

export function createPreviewSupervisor(ctx: PreviewRelayContext): PreviewSupervisor {
  const { deps } = ctx;
  const handles = new Map<string, InstanceHandle>();
  const projectLocks = createProjectLocks();
  let reserveTail: Promise<void> = Promise.resolve();
  let shuttingDown = false;

  const runtime: SupervisorRuntime = {
    ctx,
    handles,
    projectLocks,
    isShuttingDown: () => shuttingDown,
    setShuttingDown: () => {
      shuttingDown = true;
    },
  };
  const reaper = createReaperController(runtime);

  const withReserveLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = reserveTail;
    let release!: () => void;
    reserveTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const reserveSlot = (
    req: LaunchRequest,
  ): Promise<
    | { kind: "ok"; row: PreviewInstanceRecord; port: number }
    | { kind: "capacity_reached" }
    | { kind: "port_exhausted" }
  > =>
    withReserveLock(async () => {
      const activeDb = await deps.repo.countActive(deps.db);
      if (Math.max(activeDb, countActiveHandles(handles)) >= deps.tuning.maxInstances) {
        return { kind: "capacity_reached" };
      }
      const excluded = new Set(await deps.repo.listAllocatedPorts(deps.db));
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const port = await deps.portPool.acquire(excluded);
        if (port === undefined) return { kind: "port_exhausted" };
        try {
          const now = ctx.now();
          const row = await deps.db.transaction(async (tx) => {
            const inserted = await deps.repo.upsertStarting(tx, {
              projectId: req.projectId,
              targetKind: req.targetKind,
              sandboxId: req.sandboxId,
              targetRef: req.targetRef,
              commit: req.commit,
              port,
              startedById: req.actorId,
              now,
            });
            await ctx.emit(
              tx,
              INSTANCE_STARTING,
              req.projectId,
              {
                projectId: req.projectId,
                slug: req.slug,
                targetKind: req.targetKind,
                sandboxId: req.sandboxId,
                targetRef: req.targetRef,
                commit: req.commit,
                actorId: req.actorId,
                cause: req.cause,
              },
              req.traceId,
            );
            return inserted;
          });
          return { kind: "ok", row, port };
        } catch (err) {
          deps.portPool.release(port);
          if (isUniqueViolation(err)) {
            excluded.add(port);
            continue;
          }
          throw err;
        }
      }
      return { kind: "port_exhausted" };
    });

  const launch = async (req: LaunchRequest): Promise<LaunchResult> => {
    if (shuttingDown) return { kind: "in_flight", message: "服务正在关闭，无法启动预览" };
    const pre = handles.get(req.projectId);
    if (pre !== undefined && (pre.status === "starting" || pre.status === "stopping")) {
      return { kind: "in_flight", message: "该工程的预览正处于启动或停止迁移中，请稍后再试" };
    }

    return projectLocks.run(req.projectId, async () => {
      if (shuttingDown) return { kind: "in_flight", message: "服务正在关闭，无法启动预览" };
      const existingHandle = handles.get(req.projectId);
      const existingRow = await deps.repo.findByProjectId(deps.db, req.projectId);
      if (
        existingHandle?.status === "starting" ||
        existingHandle?.status === "stopping" ||
        existingRow?.status === "starting" ||
        existingRow?.status === "stopping"
      ) {
        return { kind: "in_flight", message: "该工程的预览正处于启动或停止迁移中，请稍后再试" };
      }

      if (req.cause === "start" && existingRow?.status === "running") {
        const sameTarget =
          existingRow.targetKind === req.targetKind &&
          existingRow.sandboxId === req.sandboxId &&
          existingRow.runningCommit === req.commit;
        if (sameTarget) return { kind: "already_running", row: existingRow };
        return {
          kind: "in_flight",
          message: "该工程已有预览在运行且目标或提交已变更，请先停止或调用更新重启",
        };
      }

      if (
        req.cause === "restart" &&
        (existingHandle !== undefined || existingRow?.status === "running")
      ) {
        await stopHandleLocked(
          runtime,
          req.projectId,
          req.slug,
          "restart",
          req.actorId,
          req.traceId,
        );
      }

      const reserved = await reserveSlot(req);
      if (reserved.kind !== "ok") return reserved;

      const startNow = ctx.now();
      const handle: InstanceHandle = {
        projectId: req.projectId,
        slug: req.slug,
        status: "starting",
        phase: "extracting",
        port: reserved.port,
        targetKind: req.targetKind,
        sandboxId: req.sandboxId,
        commit: req.commit,
        actorId: req.actorId,
        startedAtMs: startNow.getTime(),
        lastActiveAt: startNow,
        lastPersistedActiveAt: startNow,
        abortController: new AbortController(),
        process: undefined,
        pipelineDone: Promise.resolve(),
        wsClosers: new Set(),
        stopping: false,
      };
      handles.set(req.projectId, handle);

      handle.pipelineDone = runStartupPipeline(ctx, {
        projectId: req.projectId,
        slug: req.slug,
        commit: req.commit,
        port: reserved.port,
        declaration: req.declaration,
        signal: handle.abortController.signal,
        traceId: req.traceId,
        async onPhase(phase) {
          if (handle.stopping) return;
          handle.phase = phase;
          await deps.repo
            .updatePhase(deps.db, req.projectId, phase, ctx.now())
            .catch(() => undefined);
        },
        onProcess(proc) {
          handle.process = proc;
        },
        async onRunning(_runDir, proc) {
          if (handle.stopping || handles.get(req.projectId) !== handle) {
            await proc.stop(deps.tuning.stopGraceMs).catch(() => undefined);
            return;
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
          // 运行后意外退出自动回收端口与状态。
          void proc.exited.then(async () => {
            if (handle.stopping || handles.get(req.projectId) !== handle) return;
            await projectLocks.run(req.projectId, async () => {
              if (handle.stopping || handles.get(req.projectId) !== handle) return;
              handle.stopping = true;
              closeAllWs(handle);
              deps.portPool.release(handle.port);
              handles.delete(req.projectId);
              const at = ctx.now();
              const stillThere = await deps.repo.findByProjectId(deps.db, req.projectId);
              if (stillThere === undefined) return;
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
            });
          });
        },
        async onFailed(phase, reason, err) {
          if (handle.stopping || handles.get(req.projectId) !== handle) return;
          handle.stopping = true;
          closeAllWs(handle);
          deps.portPool.release(handle.port);
          handles.delete(req.projectId);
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
          const at = ctx.now();
          const stillThere = await deps.repo.findByProjectId(deps.db, req.projectId);
          if (stillThere === undefined) return;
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
        },
      }).catch((err: unknown) => {
        deps.log.error({ projectId: req.projectId, err }, "预览启动管线未捕获异常");
      });

      return { kind: "started", row: reserved.row };
    });
  };

  const stop = async (
    projectId: string,
    slug: string,
    reason: ActiveStopReason,
    actorId: string | undefined,
    traceId: string | undefined,
  ): Promise<StopResult> => {
    if (handles.get(projectId)?.status === "stopping") return { kind: "in_flight" };
    return projectLocks.run(projectId, async () => {
      if (handles.get(projectId)?.status === "stopping") return { kind: "in_flight" };
      const row = await stopHandleLocked(runtime, projectId, slug, reason, actorId, traceId);
      return { kind: "stopped", row };
    });
  };

  return {
    launch,
    stop,
    getActiveTarget(projectId) {
      const handle = handles.get(projectId);
      if (handle === undefined || handle.status !== "running" || handle.stopping) return undefined;
      return { status: "running", port: handle.port, slug: handle.slug };
    },
    liveLastActiveAt(projectId) {
      return handles.get(projectId)?.lastActiveAt;
    },
    touchActivity(projectId) {
      const handle = handles.get(projectId);
      if (handle === undefined || handle.status !== "running" || handle.stopping) return;
      const now = ctx.now();
      handle.lastActiveAt = now;
      if (
        now.getTime() - handle.lastPersistedActiveAt.getTime() >=
        deps.tuning.activityPersistIntervalMs
      ) {
        handle.lastPersistedActiveAt = now;
        void deps.repo.touchLastActive(deps.db, projectId, now).catch((err: unknown) => {
          deps.log.warn({ projectId, err }, "预览活动时间回写失败");
        });
      }
    },
    registerWsSocket(projectId, close) {
      const handle = handles.get(projectId);
      if (handle === undefined || handle.stopping) {
        close();
        return () => undefined;
      }
      handle.wsClosers.add(close);
      return () => {
        handle.wsClosers.delete(close);
      };
    },
    reconcileAtBoot: reaper.reconcileAtBoot,
    startReaper: reaper.startReaper,
    reapOnce: reaper.reapOnce,
    shutdown: reaper.shutdown,
  };
}
