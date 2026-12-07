import { DEFAULT_BRANCH, type Caller } from "@nexus/projects";
import { join } from "node:path";
import { readHeadCommit, readPreviewDeclaration } from "./declaration.ts";
import { readPreviewLog } from "./process.ts";
import {
  PREVIEW_LOG_DEFAULT_BYTES,
  type PreviewInstanceView,
  type PreviewLogTailView,
  type PreviewTargetKind,
  type PreviewVersionCheckView,
} from "./schemas.ts";
import { defaultStoppedInstance, toPreviewInstance, type PreviewRelayContext } from "./shared.ts";
import type { PreviewSupervisor } from "./supervisor.ts";

/**
 * 服务端预览中继模块用例门面（铁律 8：严格 ≤ 300 行；设计 D2，2026-12-07）。
 * 覆盖 7 条控制面路由用例及启动对账、定时清扫、优雅关停入口。
 */

export type StartPreviewResult =
  | { kind: "started"; preview: PreviewInstanceView }
  | { kind: "already_running"; preview: PreviewInstanceView }
  | { kind: "not_found" }
  | { kind: "sandbox_closed" }
  | { kind: "in_flight"; message: string }
  | { kind: "capacity_reached" }
  | { kind: "port_exhausted" }
  | { kind: "declaration_missing" }
  | { kind: "declaration_invalid" };

export type StopPreviewResult =
  | { kind: "ok"; preview: PreviewInstanceView }
  | { kind: "not_found" }
  | { kind: "in_flight" };

export type VersionCheckResult =
  | { kind: "ok"; preview: PreviewInstanceView; version: PreviewVersionCheckView }
  | { kind: "not_found" };

export interface PreviewRelayService {
  list(caller: Caller): Promise<PreviewInstanceView[]>;
  get(caller: Caller, projectId: string): Promise<PreviewInstanceView | undefined>;
  start(
    caller: Caller,
    projectId: string,
    input: { sandboxId?: string | undefined },
    traceId: string | undefined,
  ): Promise<StartPreviewResult>;
  stop(caller: Caller, projectId: string, traceId: string | undefined): Promise<StopPreviewResult>;
  restart(
    caller: Caller,
    projectId: string,
    input: { sandboxId?: string | undefined },
    traceId: string | undefined,
  ): Promise<StartPreviewResult>;
  versionCheck(caller: Caller, projectId: string): Promise<VersionCheckResult>;
  readLog(
    caller: Caller,
    projectId: string,
    tailBytes?: number | undefined,
  ): Promise<PreviewLogTailView | undefined>;
  reconcileAtBoot(): Promise<void>;
  startReaper(): void;
  reapOnce(): Promise<void>;
  shutdown(): Promise<void>;
}

interface ResolvedTarget {
  targetKind: PreviewTargetKind;
  sandboxId: string | null;
  targetRef: string;
}

export function createPreviewRelayService(
  ctx: PreviewRelayContext,
  supervisor: PreviewSupervisor,
): PreviewRelayService {
  const { deps } = ctx;

  const visibleSlug = async (caller: Caller, projectId: string): Promise<string | undefined> => {
    if (!(await deps.projects.canSee(caller, projectId))) return undefined;
    return deps.projects.slugOf(projectId);
  };

  const viewOf = (
    projectId: string,
    slug: string,
    row: Awaited<ReturnType<typeof deps.repo.findByProjectId>>,
  ): PreviewInstanceView =>
    row === undefined
      ? defaultStoppedInstance(projectId, slug)
      : toPreviewInstance(
          row,
          slug,
          deps.tuning.idleTimeoutMs,
          supervisor.liveLastActiveAt(projectId),
        );

  const resolveTarget = async (
    projectId: string,
    sandboxId: string | undefined,
  ): Promise<
    { kind: "ok"; target: ResolvedTarget } | { kind: "not_found" } | { kind: "sandbox_closed" }
  > => {
    if (sandboxId === undefined) {
      return {
        kind: "ok",
        target: { targetKind: "branch", sandboxId: null, targetRef: DEFAULT_BRANCH },
      };
    }
    const snap = await deps.sandboxSnapshot(sandboxId);
    if (snap === undefined || snap.sandbox.projectId !== projectId) {
      return { kind: "not_found" };
    }
    if (snap.sandbox.mergedAt !== null || snap.sandbox.discardedAt !== null) {
      return { kind: "sandbox_closed" };
    }
    return {
      kind: "ok",
      target: { targetKind: "sandbox", sandboxId, targetRef: snap.sandbox.branch },
    };
  };

  const launchPreview = async (
    caller: Caller,
    projectId: string,
    sandboxId: string | undefined,
    cause: "start" | "restart",
    traceId: string | undefined,
  ): Promise<StartPreviewResult> => {
    const slug = await visibleSlug(caller, projectId);
    if (slug === undefined) return { kind: "not_found" };

    const targetRes = await resolveTarget(projectId, sandboxId);
    if (targetRes.kind !== "ok") return targetRes;

    const repoPath = deps.repoPathOf(projectId);
    const commit = await readHeadCommit(deps.git, repoPath, targetRes.target.targetRef);
    const decl = await readPreviewDeclaration(deps.git, repoPath, commit, (err) => {
      deps.log.warn({ requestId: traceId, projectId, slug, err }, "读取预览声明失败");
    });
    if (!decl.ok) return { kind: decl.reason };

    const result = await supervisor.launch({
      projectId,
      slug,
      targetKind: targetRes.target.targetKind,
      sandboxId: targetRes.target.sandboxId,
      targetRef: targetRes.target.targetRef,
      commit,
      declaration: decl.value,
      actorId: caller.id,
      cause,
      traceId,
    });
    if (result.kind === "started") {
      return { kind: "started", preview: viewOf(projectId, slug, result.row) };
    }
    if (result.kind === "already_running") {
      return { kind: "already_running", preview: viewOf(projectId, slug, result.row) };
    }
    return result;
  };

  return {
    async list(caller) {
      const visible = await deps.projects.list(caller);
      if (visible.length === 0) return [];
      const rows = await deps.repo.listByProjectIds(
        deps.db,
        visible.map((item) => item.id),
      );
      const byProject = new Map(rows.map((row) => [row.projectId, row]));
      return visible.map((project) => viewOf(project.id, project.slug, byProject.get(project.id)));
    },

    async get(caller, projectId) {
      const slug = await visibleSlug(caller, projectId);
      if (slug === undefined) return undefined;
      const row = await deps.repo.findByProjectId(deps.db, projectId);
      return viewOf(projectId, slug, row);
    },

    start: (caller, projectId, input, traceId) =>
      launchPreview(caller, projectId, input.sandboxId, "start", traceId),

    async stop(caller, projectId, traceId) {
      const slug = await visibleSlug(caller, projectId);
      if (slug === undefined) return { kind: "not_found" };
      const res = await supervisor.stop(projectId, slug, "manual", caller.id, traceId);
      if (res.kind === "in_flight") return { kind: "in_flight" };
      return { kind: "ok", preview: viewOf(projectId, slug, res.row) };
    },

    restart: (caller, projectId, input, traceId) =>
      launchPreview(caller, projectId, input.sandboxId, "restart", traceId),

    async versionCheck(caller, projectId) {
      const slug = await visibleSlug(caller, projectId);
      if (slug === undefined) return { kind: "not_found" };
      const existing = await deps.repo.findByProjectId(deps.db, projectId);
      const targetRef = existing?.targetRef ?? DEFAULT_BRANCH;
      const latestCommit = await readHeadCommit(deps.git, deps.repoPathOf(projectId), targetRef);
      const checkedAt = ctx.now();
      let preview: PreviewInstanceView;
      if (existing !== undefined) {
        const updated =
          (await deps.repo.updateLatestCommit(deps.db, projectId, latestCommit, checkedAt)) ??
          existing;
        preview = viewOf(projectId, slug, updated);
      } else {
        preview = { ...defaultStoppedInstance(projectId, slug), latestCommit };
      }
      return {
        kind: "ok",
        preview,
        version: {
          targetRef,
          runningCommit: preview.runningCommit,
          latestCommit,
          stale: preview.stale,
          checkedAt: checkedAt.toISOString(),
        },
      };
    },

    async readLog(caller, projectId, tailBytes) {
      const slug = await visibleSlug(caller, projectId);
      if (slug === undefined) return undefined;
      const logPath = join(deps.previewRoot, projectId, "preview.log");
      return readPreviewLog(logPath, tailBytes ?? PREVIEW_LOG_DEFAULT_BYTES, [
        deps.previewRoot,
        deps.projectsRoot,
        deps.dataDir,
      ]);
    },

    reconcileAtBoot: () => supervisor.reconcileAtBoot(),
    startReaper: () => supervisor.startReaper(),
    reapOnce: () => supervisor.reapOnce(),
    shutdown: () => supervisor.shutdown(),
  };
}
