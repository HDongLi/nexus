import type { ProjectLocks } from "@nexus/sessions";
import type { PreviewDeclaration } from "./declaration.ts";
import { INSTANCE_STOPPED, type ActiveStopReason } from "./events.ts";
import type { PreviewInstanceRecord } from "./repo.ts";
import type { PreviewPhase, PreviewTargetKind } from "./schemas.ts";
import type { PreviewLaunchedProcess, PreviewRelayContext } from "./shared.ts";

/**
 * 监管器内部句柄与共享停机原语（铁律 8：从 supervisor.ts 拆出，保持单文件 ≤ 300 行，2026-12-07）。
 */

export interface InstanceHandle {
  projectId: string;
  slug: string;
  status: "starting" | "running" | "stopping";
  phase: PreviewPhase;
  port: number;
  targetKind: PreviewTargetKind;
  sandboxId: string | null;
  commit: string;
  actorId: string;
  startedAtMs: number;
  lastActiveAt: Date;
  lastPersistedActiveAt: Date;
  abortController: AbortController;
  process: PreviewLaunchedProcess | undefined;
  pipelineDone: Promise<void>;
  wsClosers: Set<() => void>;
  stopping: boolean;
}

export interface ActivePreviewTarget {
  status: "running";
  port: number;
  slug: string;
}

export interface LaunchRequest {
  projectId: string;
  slug: string;
  targetKind: PreviewTargetKind;
  sandboxId: string | null;
  targetRef: string;
  commit: string;
  declaration: PreviewDeclaration;
  actorId: string;
  cause: "start" | "restart";
  traceId: string | undefined;
}

export type LaunchResult =
  | { kind: "started"; row: PreviewInstanceRecord }
  | { kind: "already_running"; row: PreviewInstanceRecord }
  | { kind: "in_flight"; message: string }
  | { kind: "capacity_reached" }
  | { kind: "port_exhausted" };

export type StopResult =
  | { kind: "stopped"; row: PreviewInstanceRecord | undefined }
  | { kind: "in_flight" };

export interface PreviewSupervisor {
  launch(req: LaunchRequest): Promise<LaunchResult>;
  stop(
    projectId: string,
    slug: string,
    reason: ActiveStopReason,
    actorId: string | undefined,
    traceId: string | undefined,
  ): Promise<StopResult>;
  getActiveTarget(projectId: string): ActivePreviewTarget | undefined;
  liveLastActiveAt(projectId: string): Date | undefined;
  touchActivity(projectId: string): void;
  registerWsSocket(projectId: string, close: () => void): () => void;
  reconcileAtBoot(): Promise<void>;
  startReaper(): void;
  reapOnce(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface SupervisorRuntime {
  ctx: PreviewRelayContext;
  handles: Map<string, InstanceHandle>;
  projectLocks: ProjectLocks;
  isShuttingDown(): boolean;
  setShuttingDown(): void;
}

export function closeAllWs(handle: InstanceHandle): void {
  for (const close of Array.from(handle.wsClosers)) {
    try {
      close();
    } catch {
      // 连接已关闭。
    }
  }
  handle.wsClosers.clear();
}

export function countActiveHandles(handles: ReadonlyMap<string, InstanceHandle>): number {
  let count = 0;
  for (const handle of handles.values()) {
    if (handle.status === "starting" || handle.status === "running") count += 1;
  }
  return count;
}

/** 已持有 projectLocks[projectId] 时的优雅停机与落库停态发事件。 */
export async function stopHandleLocked(
  runtime: SupervisorRuntime,
  projectId: string,
  slug: string,
  reason: ActiveStopReason,
  actorId: string | undefined,
  traceId: string | undefined,
): Promise<PreviewInstanceRecord | undefined> {
  const { ctx, handles } = runtime;
  const { deps } = ctx;
  const handle = handles.get(projectId);
  const row = await deps.repo.findByProjectId(deps.db, projectId);
  if (handle === undefined) {
    if (row === undefined || row.status === "stopped" || row.status === "failed") return row;
    const now = ctx.now();
    return deps.db.transaction(async (tx) => {
      const updated = await deps.repo.markStopped(tx, projectId, {
        stopReason: reason,
        stoppedAt: now,
        updatedAt: now,
      });
      await ctx.emit(
        tx,
        INSTANCE_STOPPED,
        projectId,
        { projectId, slug, reason, ...(actorId === undefined ? {} : { actorId }) },
        traceId,
      );
      return updated;
    });
  }

  handle.stopping = true;
  handle.status = "stopping";
  handle.phase = "stopping";
  await deps.repo.markStopping(deps.db, projectId, ctx.now()).catch(() => undefined);
  closeAllWs(handle);
  handle.abortController.abort();
  if (handle.process !== undefined) {
    await handle.process.stop(deps.tuning.stopGraceMs).catch(() => undefined);
  }
  await handle.pipelineDone.catch(() => undefined);
  deps.portPool.release(handle.port);
  if (handles.get(projectId) === handle) handles.delete(projectId);

  const now = ctx.now();
  return deps.db.transaction(async (tx) => {
    const updated = await deps.repo.markStopped(tx, projectId, {
      stopReason: reason,
      stoppedAt: now,
      updatedAt: now,
    });
    await ctx.emit(
      tx,
      INSTANCE_STOPPED,
      projectId,
      { projectId, slug, reason, ...(actorId === undefined ? {} : { actorId }) },
      traceId,
    );
    return updated;
  });
}
