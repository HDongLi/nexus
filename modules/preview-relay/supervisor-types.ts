import type { ProjectLocks } from "@nexus/sessions";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { PreviewDeclaration } from "./declaration.ts";
import { INSTANCE_STOPPED, type ActiveStopReason } from "./events.ts";
import type { PortPool } from "./ports.ts";
import type { PreviewInstanceRecord } from "./repo.ts";
import type { PreviewPhase, PreviewTargetKind } from "./schemas.ts";
import type {
  PreviewLaunchedProcess,
  PreviewRelayContext,
  ResolvedPreviewRelayDeps,
} from "./shared.ts";

/**
 * 监管器内部句柄与共享停机原语（铁律 8：与 supervisor.ts 分工保持单文件 ≤ 400 行，2026-12-10）。
 */

export interface InstanceHandle {
  projectId: string;
  slug: string;
  status: "starting" | "running" | "stopping";
  phase: PreviewPhase;
  port: number;
  portReleased: boolean;
  targetKind: PreviewTargetKind;
  sandboxId: string | null;
  commit: string;
  actorId: string;
  startedAtMs: number;
  lastActiveAt: Date;
  lastPersistedActiveAt: Date;
  abortController: AbortController;
  process: PreviewLaunchedProcess | undefined;
  /** 原地重启承接时指向仍在后台退出的上一代句柄，确保停机/关停连带排空旧进程树。 */
  priorHandle: InstanceHandle | undefined;
  pipelineDone: Promise<void>;
  /** 完整落定信号（AGENTS.md Linux 铁律）：子进程树退出、日志刷盘、pipelineDone 与出册全部完成后才兑现。 */
  done: Promise<void>;
  resolveDone: () => void;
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

export type ManagedStopOutcome =
  | { kind: "stopped"; row: PreviewInstanceRecord | undefined }
  | { kind: "in_flight" }
  | { kind: "skipped" };

export function createHandleDone(): { done: Promise<void>; resolveDone: () => void } {
  let settled = false;
  let resolveFn!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveFn = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
  });
  return { done, resolveDone: resolveFn };
}

export function releaseHandlePort(deps: ResolvedPreviewRelayDeps, handle: InstanceHandle): void {
  if (handle.portReleased) return;
  handle.portReleased = true;
  deps.portPool.release(handle.port);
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

/**
 * 在工程锁外排空句柄关联的全部子进程组（含上一代承接进程）与后台管线；
 * 若传入 portPool 且曾拉起子进程，在交还槽位前确认回环端口已可重新绑定（2026-12-12 Linux CI #131 实弹加固）。
 */
export async function drainHandleResources(
  handle: InstanceHandle,
  graceMs: number,
  forceKillWaitMs?: number,
  portPool?: PortPool,
): Promise<void> {
  let hadProcess = handle.priorHandle !== undefined || handle.process !== undefined;
  closeAllWs(handle);
  if (handle.priorHandle !== undefined) {
    await drainHandleResources(handle.priorHandle, graceMs, forceKillWaitMs);
    await handle.priorHandle.done;
  }
  if (handle.process !== undefined) {
    hadProcess = true;
    await handle.process.stop(graceMs, forceKillWaitMs).catch(() => undefined);
  }
  handle.abortController.abort();
  if (handle.process !== undefined) {
    hadProcess = true;
    await handle.process.stop(graceMs, forceKillWaitMs).catch(() => undefined);
  }
  await handle.pipelineDone.catch(() => undefined);
  if (handle.process !== undefined) {
    hadProcess = true;
    await handle.process.stop(graceMs, forceKillWaitMs).catch(() => undefined);
  }
  if (hadProcess && portPool?.waitUntilBindable !== undefined) {
    const portWaitMs = Math.min(1_500, Math.max(300, graceMs));
    await portPool.waitUntilBindable(handle.port, portWaitMs);
  }
}

/**
 * 三段式受控停机（2026-12-10 PR-08 终态互斥修复）：
 * 1. projectLocks 内原子翻转 stopping 并持久化，绝不跨进程等待占锁，避免阻塞管线终态回调导致死锁；
 * 2. 锁外排空子进程树与启动管线；
 * 3. projectLocks 内释放端口、出册、落库 stopped 并发事件，最后兑现 handle.done。
 */
export async function stopProjectInstance(
  runtime: SupervisorRuntime,
  input: {
    projectId: string;
    slug: string;
    reason: ActiveStopReason;
    actorId?: string | undefined;
    traceId?: string | undefined;
    guard?: ((handle: InstanceHandle) => boolean) | undefined;
  },
): Promise<ManagedStopOutcome> {
  const { ctx, handles, projectLocks } = runtime;
  const { deps } = ctx;
  const { projectId, slug, reason, actorId, traceId, guard } = input;

  type Step1 =
    | { step: "skipped" }
    | { step: "in_flight" }
    | { step: "done"; row: PreviewInstanceRecord | undefined }
    | { step: "drain"; handle: InstanceHandle };

  const step1 = await projectLocks.run<Step1>(projectId, async () => {
    const handle = handles.get(projectId);
    if (handle !== undefined) {
      if (guard !== undefined && !guard(handle)) return { step: "skipped" };
      if (handle.stopping || handle.status === "stopping") return { step: "in_flight" };
      handle.stopping = true;
      handle.status = "stopping";
      handle.phase = "stopping";
      closeAllWs(handle);
      handle.abortController.abort();
      if (!runtime.isShuttingDown()) {
        await deps.repo.markStopping(deps.db, projectId, ctx.now()).catch(() => undefined);
      }
      return { step: "drain", handle };
    }

    if (guard !== undefined) return { step: "skipped" };
    const row = await deps.repo.findByProjectId(deps.db, projectId);
    if (row === undefined || row.status === "stopped" || row.status === "failed") {
      return { step: "done", row };
    }
    if (row.status === "stopping") return { step: "in_flight" };
    if (runtime.isShuttingDown()) return { step: "done", row };

    const now = ctx.now();
    const updated = await deps.db.transaction(async (tx) => {
      const nextRow = await deps.repo.markStopped(tx, projectId, {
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
      return nextRow;
    });
    return { step: "done", row: updated };
  });

  if (step1.step === "skipped") return { kind: "skipped" };
  if (step1.step === "in_flight") return { kind: "in_flight" };
  if (step1.step === "done") return { kind: "stopped", row: step1.row };

  await drainHandleResources(
    step1.handle,
    deps.tuning.stopGraceMs,
    undefined,
    runtime.isShuttingDown() ? undefined : deps.portPool,
  );

  const finalRow = await projectLocks.run(projectId, async () => {
    try {
      if (runtime.isShuttingDown()) {
        return await deps.repo.findByProjectId(deps.db, projectId).catch(() => undefined);
      }
      const existing = await deps.repo.findByProjectId(deps.db, projectId);
      if (existing === undefined) {
        await rm(join(deps.previewRoot, projectId), { recursive: true, force: true }).catch(
          () => undefined,
        );
        return undefined;
      }
      const now = ctx.now();
      return await deps.db.transaction(async (tx) => {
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
    } finally {
      releaseHandlePort(deps, step1.handle);
      if (handles.get(projectId) === step1.handle) handles.delete(projectId);
      step1.handle.resolveDone();
    }
  });

  return { kind: "stopped", row: finalRow };
}
