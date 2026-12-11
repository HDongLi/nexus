import { PORTAL_ENTRY_UPDATED } from "./events.ts";
import { listAdminApps, listUserApps } from "./read.ts";
import {
  effectiveSubpathOf,
  resolveEntryUrl,
  sameEntryConfig,
  validateEntryConfig,
} from "./rules.ts";
import type { AppEntryConfig, PortalApp, UpsertAppEntryInput } from "./schemas.ts";
import {
  DEFAULT_ENTRY,
  isForeignKeyViolation,
  isUniqueViolation,
  toAppEntryConfig,
  type Caller,
  type ListAdminAppsResult,
  type PortalContext,
  type ResetEntryResult,
  type UpsertEntryResult,
} from "./shared.ts";

/**
 * 门户模块用例门面（设计 P2「模块边界」，2026-12-06 W2-P2-BE；上限 300 行）。
 * 两条只读聚合在 read.ts；两条写用例在同一事务内落库并发 portal.entry.updated（AP-10）。
 */

export interface PortalService {
  /** 用户应用大厅读面：可见 + 存在权威生效绑定 + published=true，按 sortOrder、slug 升序（AP-08）。 */
  listUserApps(caller: Caller): Promise<PortalApp[]>;
  /** 生产管理台读面：系统管理员全量、工程管理员所辖子集、无管辖工程普通用户回 forbidden（AP-09、2026-12-10 T-0115）。 */
  listAdminApps(caller: Caller): Promise<ListAdminAppsResult>;
  /** 配置或更新工程入口元数据：校验规则、冲突防撞、省略 category 保值、同事务发事件、原值重发幂等（AP-02、AP-06、AP-07、AP-10；2026-12-11 T-0123）。 */
  upsertEntry(
    caller: Caller,
    projectId: string,
    input: UpsertAppEntryInput,
    traceId?: string | undefined,
  ): Promise<UpsertEntryResult>;
  /** 恢复默认入口配置：删自定义行并同事务发 reset=true 事件；原本默认不写库不发事件（AP-10）。 */
  resetEntry(
    caller: Caller,
    projectId: string,
    traceId?: string | undefined,
  ): Promise<ResetEntryResult>;
}

export function createPortalService(ctx: PortalContext): PortalService {
  return {
    listUserApps: (caller) => listUserApps(ctx, caller),
    listAdminApps: (caller) => listAdminApps(ctx, caller),
    upsertEntry: (caller, projectId, input, traceId) =>
      upsertEntry(ctx, caller, projectId, input, traceId),
    resetEntry: (caller, projectId, traceId) => resetEntry(ctx, caller, projectId, traceId),
  };
}

async function upsertEntry(
  ctx: PortalContext,
  caller: Caller,
  projectId: string,
  input: UpsertAppEntryInput,
  traceId: string | undefined,
): Promise<UpsertEntryResult> {
  const { deps } = ctx;
  if (!caller.isAdmin && !(await deps.projects.isProjectAdmin(projectId, caller.id))) {
    return { kind: "forbidden" };
  }

  const validated = validateEntryConfig(input);
  if (!validated.ok) return validated;
  const normalizedCategory = input.category === undefined ? undefined : input.category.trim();

  const slug = await deps.projects.slugOf(projectId);
  if (slug === undefined) return { kind: "not_found" };

  const effectiveSubpath =
    input.entryMode === "subpath" ? effectiveSubpathOf(slug, input.subpath) : null;

  // 跨模块读排在事务外（不共享事务、避免单连接库死锁）：找是否有其他工程默认以该短名作生效子路径。
  const slugOwner =
    effectiveSubpath === null
      ? undefined
      : (await deps.projects.list({ id: caller.id, isAdmin: true, groupIds: [] })).find(
          (project) => project.id !== projectId && project.slug.toLowerCase() === effectiveSubpath,
        );

  const resolvedEntryUrl = resolveEntryUrl(slug, input);

  try {
    return await deps.db.transaction(async (tx): Promise<UpsertEntryResult> => {
      const existing = await deps.repo.findByProjectId(tx, projectId);
      const current = toAppEntryConfig(existing);
      // 2026-12-11 T-0123：PUT 省略 category 时新建默认空串、更新既有行保留 existing.category 不误擦除。
      const nextEntry: AppEntryConfig = {
        entryMode: input.entryMode,
        subpath: input.subpath,
        externalUrl: input.externalUrl,
        icon: input.icon,
        description: input.description,
        category: normalizedCategory ?? current.category,
        published: input.published,
        sortOrder: input.sortOrder,
      };
      if (sameEntryConfig(current, nextEntry)) {
        return { kind: "ok", entry: nextEntry, resolvedEntryUrl };
      }

      if (effectiveSubpath !== null) {
        const takenByRow = await deps.repo.findByEffectiveSubpath(tx, effectiveSubpath);
        if (takenByRow !== undefined && takenByRow.projectId !== projectId) {
          return { kind: "subpath_taken" };
        }
        if (slugOwner !== undefined) {
          // 若该工程尚未写入自定义行，则其生效子路径默认仍为其自身 slug（AP-05、AP-06）。
          const ownerRow = await deps.repo.findByProjectId(tx, slugOwner.id);
          if (ownerRow === undefined) return { kind: "subpath_taken" };
        }
      }

      const at = ctx.now();
      await deps.repo.upsert(tx, {
        projectId,
        entryMode: nextEntry.entryMode,
        subpath: nextEntry.subpath,
        effectiveSubpath,
        externalUrl: nextEntry.externalUrl,
        icon: nextEntry.icon,
        description: nextEntry.description,
        category: nextEntry.category,
        published: nextEntry.published,
        sortOrder: nextEntry.sortOrder,
        updatedById: caller.id,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      });
      await ctx.emit(
        tx,
        PORTAL_ENTRY_UPDATED,
        projectId,
        {
          projectId,
          actorId: caller.id,
          entryMode: nextEntry.entryMode,
          published: nextEntry.published,
          reset: false,
        },
        traceId,
      );
      return { kind: "ok", entry: nextEntry, resolvedEntryUrl };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "subpath_taken" };
    if (isForeignKeyViolation(err)) return { kind: "not_found" };
    throw err;
  }
}

async function resetEntry(
  ctx: PortalContext,
  caller: Caller,
  projectId: string,
  traceId: string | undefined,
): Promise<ResetEntryResult> {
  const { deps } = ctx;
  if (!caller.isAdmin && !(await deps.projects.isProjectAdmin(projectId, caller.id))) {
    return { kind: "forbidden" };
  }
  const slug = await deps.projects.slugOf(projectId);
  if (slug === undefined) return { kind: "not_found" };

  await deps.db.transaction(async (tx) => {
    const existing = await deps.repo.findByProjectId(tx, projectId);
    if (existing === undefined) return;
    const deleted = await deps.repo.deleteByProjectId(tx, projectId);
    if (!deleted) return;
    if (!sameEntryConfig(toAppEntryConfig(existing), DEFAULT_ENTRY)) {
      await ctx.emit(
        tx,
        PORTAL_ENTRY_UPDATED,
        projectId,
        {
          projectId,
          actorId: caller.id,
          entryMode: DEFAULT_ENTRY.entryMode,
          published: DEFAULT_ENTRY.published,
          reset: true,
        },
        traceId,
      );
    }
  });
  return { kind: "ok" };
}
