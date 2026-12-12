import { isUniqueViolation } from "@nexus/db";
import { createProjectLocks } from "@nexus/sessions";
import { INSTANCE_STARTING, INSTANCE_STOPPED, type ActiveStopReason } from "./events.ts";
import { createReaperController } from "./reaper.ts";
import type { PreviewInstanceRecord } from "./repo.ts";
import type { PreviewRelayContext } from "./shared.ts";
import { attachHandlePipeline } from "./supervisor-runner.ts";
import {
  closeAllWs,
  countActiveHandles,
  createHandleDone,
  drainHandleResources,
  stopProjectInstance,
  type InstanceHandle,
  type LaunchRequest,
  type LaunchResult,
  type PreviewSupervisor,
  type StopResult,
  type SupervisorRuntime,
} from "./supervisor-types.ts";

/**
 * 服务端预览实例监管器（PR-07..PR-11、PR-15、PR-16，设计 D2，2026-12-07；2026-12-10 Wave 0 加固）。
 * 负责单工程单飞互斥、全局并发上限、端口池原子预留与重启原地承接、活动续命与 WS 连接登记。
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

  const reserveFreshSlotLocked = async (
    req: LaunchRequest,
    retireRunningDbRow: boolean,
  ): Promise<
    | { kind: "ok"; row: PreviewInstanceRecord; port: number }
    | { kind: "capacity_reached" }
    | { kind: "port_exhausted" }
  > => {
    if (retireRunningDbRow) {
      const stopNow = ctx.now();
      await deps.db.transaction(async (tx) => {
        await deps.repo.markStopped(tx, req.projectId, {
          stopReason: "restart",
          stoppedAt: stopNow,
          updatedAt: stopNow,
        });
        await ctx.emit(
          tx,
          INSTANCE_STOPPED,
          req.projectId,
          { projectId: req.projectId, slug: req.slug, reason: "restart", actorId: req.actorId },
          req.traceId,
        );
      });
    }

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
  };

  const launch = async (req: LaunchRequest): Promise<LaunchResult> => {
    if (shuttingDown) return { kind: "in_flight", message: "服务正在关闭，无法启动预览" };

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

      if (
        req.cause === "start" &&
        (existingRow?.status === "running" || existingHandle?.status === "running")
      ) {
        const sameTarget =
          existingRow !== undefined &&
          existingRow.status === "running" &&
          existingRow.targetKind === req.targetKind &&
          existingRow.sandboxId === req.sandboxId &&
          existingRow.runningCommit === req.commit;
        if (sameTarget) return { kind: "already_running", row: existingRow };
        return {
          kind: "in_flight",
          message: "该工程已有预览在运行且目标或提交已变更，请先停止或调用更新重启",
        };
      }

      let reserved:
        | { kind: "ok"; row: PreviewInstanceRecord; port: number }
        | { kind: "capacity_reached" }
        | { kind: "port_exhausted" };
      let priorHandle: InstanceHandle | undefined;
      let priorDrain: Promise<void> | undefined;

      // 2026-12-10 PR-07 & PR-08/09：在役实例执行 restart 时原地承接槽位与端口，异步排空旧进程（≤ 200ms 回 202），
      // 杜绝先释放槽位/端口在满载并发下被他工程抢占；后台须等旧句柄 done 后才起新管线（AGENTS.md Linux 铁律）。
      if (req.cause === "restart" && existingHandle !== undefined) {
        const reusedPort = existingHandle.port;
        existingHandle.stopping = true;
        existingHandle.status = "stopping";
        existingHandle.phase = "stopping";
        existingHandle.portReleased = true;
        closeAllWs(existingHandle);
        existingHandle.abortController.abort();
        priorHandle = existingHandle;
        priorDrain = (async () => {
          await drainHandleResources(
            existingHandle,
            deps.tuning.stopGraceMs,
            undefined,
            deps.portPool,
          );
          existingHandle.resolveDone();
        })();

        try {
          const row = await withReserveLock(async () => {
            const now = ctx.now();
            return deps.db.transaction(async (tx) => {
              await ctx.emit(
                tx,
                INSTANCE_STOPPED,
                req.projectId,
                {
                  projectId: req.projectId,
                  slug: req.slug,
                  reason: "restart",
                  actorId: req.actorId,
                },
                req.traceId,
              );
              const inserted = await deps.repo.upsertStarting(tx, {
                projectId: req.projectId,
                targetKind: req.targetKind,
                sandboxId: req.sandboxId,
                targetRef: req.targetRef,
                commit: req.commit,
                port: reusedPort,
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
          });
          reserved = { kind: "ok", row, port: reusedPort };
        } catch (err) {
          deps.portPool.release(reusedPort);
          if (handles.get(req.projectId) === existingHandle) handles.delete(req.projectId);
          throw err;
        }
      } else {
        const retireDbOnly = req.cause === "restart" && existingRow?.status === "running";
        reserved = await withReserveLock(() => reserveFreshSlotLocked(req, retireDbOnly));
      }

      if (reserved.kind !== "ok") return reserved;

      const startNow = ctx.now();
      const { done, resolveDone } = createHandleDone();
      const handle: InstanceHandle = {
        projectId: req.projectId,
        slug: req.slug,
        status: "starting",
        phase: "extracting",
        port: reserved.port,
        portReleased: false,
        targetKind: req.targetKind,
        sandboxId: req.sandboxId,
        commit: req.commit,
        actorId: req.actorId,
        startedAtMs: startNow.getTime(),
        lastActiveAt: startNow,
        lastPersistedActiveAt: startNow,
        abortController: new AbortController(),
        process: undefined,
        priorHandle,
        pipelineDone: Promise.resolve(),
        done,
        resolveDone,
        wsClosers: new Set(),
        stopping: false,
      };
      handles.set(req.projectId, handle);
      attachHandlePipeline(runtime, req, handle, priorDrain);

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
    const res = await stopProjectInstance(runtime, { projectId, slug, reason, actorId, traceId });
    if (res.kind === "in_flight") return { kind: "in_flight" };
    return { kind: "stopped", row: res.kind === "stopped" ? res.row : undefined };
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
