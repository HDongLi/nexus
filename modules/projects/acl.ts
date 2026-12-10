import {
  PROJECT_ACCESS_CHANGED,
  PROJECT_ADMINS_CHANGED,
  PROJECT_COLLABORATORS_CHANGED,
} from "./events.ts";
import type { ProjectRecord } from "./repo.ts";
import type { Caller, ProjectGroupSummary, ProjectsContext } from "./shared.ts";

/**
 * 两级管理员与双面工程赋权用例（2026-12-10 T-0115，设计 2A §4.1、§5.1、§6.1、§6.2）：
 * - Dev 研发编辑门禁：canEdit / listEditable
 * - 工程管理员判定、管辖清单与指派/移交：isProjectAdmin / listAdministeredProjectIds / getProjectAdmins / setProjectAdmins
 * - Dev 协同编辑赋权：getProjectCollaborators / setProjectCollaborators
 * - Prod 工程级访问组与直接用户（viewer）赋权：getProjectAccess / setProjectAccess / viewerCoverageByProject
 */

export type GetProjectAdminsResult =
  | { kind: "ok"; projectId: string; userIds: string[] }
  | { kind: "not_found" }
  | { kind: "forbidden" };

export type SetProjectAdminsResult =
  | { kind: "ok"; projectId: string; userIds: string[] }
  | { kind: "not_found" }
  | { kind: "invalid" }
  | { kind: "unknown_user" };

export type GetProjectCollaboratorsResult =
  | { kind: "ok"; projectId: string; adminUserIds: string[]; editorUserIds: string[] }
  | { kind: "not_found" }
  | { kind: "forbidden" };

export type SetProjectCollaboratorsResult =
  | { kind: "ok"; projectId: string; adminUserIds: string[]; editorUserIds: string[] }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "invalid" }
  | { kind: "unknown_user" };

export type GetProjectAccessResult =
  | {
      kind: "ok";
      projectId: string;
      groupIds: string[];
      userIds: string[];
      availableGroups: ProjectGroupSummary[];
    }
  | { kind: "not_found" }
  | { kind: "forbidden" };

export type SetProjectAccessResult =
  | { kind: "ok"; projectId: string; groupIds: string[]; userIds: string[] }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "invalid" }
  | { kind: "unknown_group" }
  | { kind: "unknown_user" };

const diffIds = (left: readonly string[], right: readonly string[]): string[] => {
  const excluded = new Set(right);
  return left.filter((id) => !excluded.has(id));
};

const hasDuplicates = (ids: readonly string[]): boolean => new Set(ids).size !== ids.length;

export async function canEdit(
  ctx: ProjectsContext,
  caller: Caller,
  projectId: string,
): Promise<boolean> {
  const record = await ctx.deps.repo.visibleById(ctx.deps.db, projectId, ctx.editScope(caller));
  return record !== undefined;
}

export async function listEditable(ctx: ProjectsContext, caller: Caller): Promise<ProjectRecord[]> {
  return ctx.deps.repo.listVisible(ctx.deps.db, ctx.editScope(caller));
}

export async function isProjectAdmin(
  ctx: ProjectsContext,
  projectId: string,
  userId: string,
): Promise<boolean> {
  return ctx.deps.repo.hasMemberRole(ctx.deps.db, projectId, userId, "admin");
}

export async function listAdministeredProjectIds(
  ctx: ProjectsContext,
  userId: string,
): Promise<string[]> {
  return ctx.deps.repo.administeredProjectIds(ctx.deps.db, userId);
}

export async function viewerCoverageByProject(
  ctx: ProjectsContext,
): Promise<ReadonlyMap<string, number>> {
  return ctx.deps.repo.viewerCoverageByProject(ctx.deps.db);
}

export async function getProjectAdmins(
  ctx: ProjectsContext,
  caller: Caller,
  projectId: string,
): Promise<GetProjectAdminsResult> {
  const { deps } = ctx;
  const record = await deps.repo.visibleById(deps.db, projectId, ctx.editScope(caller));
  if (record === undefined) return { kind: "not_found" };
  if (!caller.isAdmin && !(await isProjectAdmin(ctx, projectId, caller.id))) {
    return { kind: "forbidden" };
  }
  const userIds = await deps.repo.memberUserIdsByRole(deps.db, projectId, "admin");
  return { kind: "ok", projectId, userIds };
}

export async function setProjectAdmins(
  ctx: ProjectsContext,
  actorId: string,
  projectId: string,
  userIds: readonly string[],
  traceId?: string | undefined,
): Promise<SetProjectAdminsResult> {
  if (userIds.length === 0 || userIds.length > 100 || hasDuplicates(userIds)) {
    return { kind: "invalid" };
  }
  const { deps } = ctx;
  const record = await deps.repo.findById(deps.db, projectId);
  if (record === undefined) return { kind: "not_found" };
  if (!(await ctx.aclQueries.usersExist(userIds))) return { kind: "unknown_user" };

  const next = [...userIds].sort();
  const applied = await deps.db.transaction(async (tx) => {
    const before = await deps.repo.memberUserIdsByRole(tx, projectId, "admin");
    const addedUserIds = diffIds(next, before);
    const removedUserIds = diffIds(before, next);
    if (addedUserIds.length === 0 && removedUserIds.length === 0) return before;

    await deps.repo.replaceMembersByRole(tx, projectId, "admin", next, actorId, ctx.now());
    await deps.repo.removeMembersByRole(tx, projectId, "editor", next);
    await ctx.emit(
      tx,
      PROJECT_ADMINS_CHANGED,
      projectId,
      { projectId, actorId, addedUserIds, removedUserIds, userIds: next },
      traceId,
    );
    return next;
  });
  return { kind: "ok", projectId, userIds: applied };
}

export async function getProjectCollaborators(
  ctx: ProjectsContext,
  caller: Caller,
  projectId: string,
): Promise<GetProjectCollaboratorsResult> {
  const { deps } = ctx;
  const record = await deps.repo.visibleById(deps.db, projectId, ctx.editScope(caller));
  if (record === undefined) return { kind: "not_found" };
  if (!caller.isAdmin && !(await isProjectAdmin(ctx, projectId, caller.id))) {
    return { kind: "forbidden" };
  }
  const [adminUserIds, rawEditors] = await Promise.all([
    deps.repo.memberUserIdsByRole(deps.db, projectId, "admin"),
    deps.repo.memberUserIdsByRole(deps.db, projectId, "editor"),
  ]);
  const adminSet = new Set(adminUserIds);
  const editorUserIds = rawEditors.filter((id) => !adminSet.has(id));
  return { kind: "ok", projectId, adminUserIds, editorUserIds };
}

export async function setProjectCollaborators(
  ctx: ProjectsContext,
  caller: Caller,
  projectId: string,
  userIds: readonly string[],
  traceId?: string | undefined,
): Promise<SetProjectCollaboratorsResult> {
  const { deps } = ctx;
  const record = await deps.repo.visibleById(deps.db, projectId, ctx.editScope(caller));
  if (record === undefined) return { kind: "not_found" };
  if (!caller.isAdmin && !(await isProjectAdmin(ctx, projectId, caller.id))) {
    return { kind: "forbidden" };
  }
  if (userIds.length > 500 || hasDuplicates(userIds)) return { kind: "invalid" };
  if (!(await ctx.aclQueries.usersExist(userIds))) return { kind: "unknown_user" };

  const applied = await deps.db.transaction(async (tx) => {
    const adminUserIds = await deps.repo.memberUserIdsByRole(tx, projectId, "admin");
    const adminSet = new Set(adminUserIds);
    const beforeRaw = await deps.repo.memberUserIdsByRole(tx, projectId, "editor");
    const before = beforeRaw.filter((id) => !adminSet.has(id));
    // 传入 ID 若已在 adminUserIds 中，保留其 admin 身份并从 editor 写入集中幂等剔除重复（设计 2A §6.1）。
    const next = [...userIds].filter((id) => !adminSet.has(id)).sort();
    const addedUserIds = diffIds(next, before);
    const removedUserIds = diffIds(before, next);
    if (addedUserIds.length === 0 && removedUserIds.length === 0) {
      if (beforeRaw.length !== before.length) {
        await deps.repo.replaceMembersByRole(tx, projectId, "editor", next, caller.id, ctx.now());
      }
      return { adminUserIds, editorUserIds: before };
    }

    await deps.repo.replaceMembersByRole(tx, projectId, "editor", next, caller.id, ctx.now());
    await ctx.emit(
      tx,
      PROJECT_COLLABORATORS_CHANGED,
      projectId,
      { projectId, actorId: caller.id, addedUserIds, removedUserIds, userIds: next },
      traceId,
    );
    return { adminUserIds, editorUserIds: next };
  });
  return { kind: "ok", projectId, ...applied };
}

export async function getProjectAccess(
  ctx: ProjectsContext,
  caller: Caller,
  projectId: string,
): Promise<GetProjectAccessResult> {
  const { deps } = ctx;
  const record = await deps.repo.visibleById(deps.db, projectId, deps.canSee(caller));
  if (record === undefined) return { kind: "not_found" };
  if (!caller.isAdmin && !(await isProjectAdmin(ctx, projectId, caller.id))) {
    return { kind: "forbidden" };
  }
  const [groupIds, userIds, availableGroups] = await Promise.all([
    deps.repo.groupIdsForProject(deps.db, projectId),
    deps.repo.memberUserIdsByRole(deps.db, projectId, "viewer"),
    ctx.aclQueries.listGroupSummaries(),
  ]);
  return { kind: "ok", projectId, groupIds, userIds, availableGroups };
}

export async function setProjectAccess(
  ctx: ProjectsContext,
  caller: Caller,
  projectId: string,
  input: { groupIds: readonly string[]; userIds: readonly string[] },
  traceId?: string | undefined,
): Promise<SetProjectAccessResult> {
  const { deps } = ctx;
  const record = await deps.repo.visibleById(deps.db, projectId, deps.canSee(caller));
  if (record === undefined) return { kind: "not_found" };
  if (!caller.isAdmin && !(await isProjectAdmin(ctx, projectId, caller.id))) {
    return { kind: "forbidden" };
  }
  if (
    input.groupIds.length > 200 ||
    hasDuplicates(input.groupIds) ||
    input.userIds.length > 500 ||
    hasDuplicates(input.userIds)
  ) {
    return { kind: "invalid" };
  }
  const [groupsOk, usersOk] = await Promise.all([
    ctx.aclQueries.groupsExist(input.groupIds),
    ctx.aclQueries.usersExist(input.userIds),
  ]);
  if (!groupsOk) return { kind: "unknown_group" };
  if (!usersOk) return { kind: "unknown_user" };

  const nextGroups = [...input.groupIds].sort();
  const nextUsers = [...input.userIds].sort();
  const applied = await deps.db.transaction(async (tx) => {
    const beforeGroups = await deps.repo.groupIdsForProject(tx, projectId);
    const beforeUsers = await deps.repo.memberUserIdsByRole(tx, projectId, "viewer");
    const addedGroupIds = diffIds(nextGroups, beforeGroups);
    const removedGroupIds = diffIds(beforeGroups, nextGroups);
    const addedUserIds = diffIds(nextUsers, beforeUsers);
    const removedUserIds = diffIds(beforeUsers, nextUsers);
    const groupsChanged = addedGroupIds.length > 0 || removedGroupIds.length > 0;
    const usersChanged = addedUserIds.length > 0 || removedUserIds.length > 0;
    if (!groupsChanged && !usersChanged) {
      return { groupIds: beforeGroups, userIds: beforeUsers };
    }

    if (groupsChanged) await deps.repo.replaceGroupsForProject(tx, projectId, nextGroups);
    if (usersChanged) {
      await deps.repo.replaceMembersByRole(
        tx,
        projectId,
        "viewer",
        nextUsers,
        caller.id,
        ctx.now(),
      );
    }
    await ctx.emit(
      tx,
      PROJECT_ACCESS_CHANGED,
      projectId,
      {
        projectId,
        actorId: caller.id,
        groupIds: nextGroups,
        userIds: nextUsers,
        addedGroupIds,
        removedGroupIds,
        addedUserIds,
        removedUserIds,
      },
      traceId,
    );
    return { groupIds: nextGroups, userIds: nextUsers };
  });
  return { kind: "ok", projectId, ...applied };
}
