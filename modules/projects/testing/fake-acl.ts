import type { NewProjectMember, ProjectAclRepo } from "../repo-acl.ts";
import type { ProjectMemberRole } from "../schema.ts";

/**
 * 单元测试内存仓储的工程级成员与按工程访问组辅助（2026-12-10 T-0115）。
 * 与 repo-acl.ts 保持完全一致的契约语义（复合主键幂等、角色隔离替换、按编号升序返回）。
 */

export interface FakeMemberRow {
  projectId: string;
  userId: string;
  role: ProjectMemberRole;
  grantedById: string | null;
  createdAt: Date;
}

export interface FakeAclState {
  groups: Array<{ projectId: string; groupId: string }>;
  members: FakeMemberRow[];
}

export function createFakeAclRepo(state: FakeAclState): ProjectAclRepo {
  const hasRole = (projectId: string, userId: string, role: ProjectMemberRole): boolean =>
    state.members.some(
      (row) => row.projectId === projectId && row.userId === userId && row.role === role,
    );

  return {
    async insertMember(_ex, row: NewProjectMember) {
      const role = row.role as ProjectMemberRole;
      if (hasRole(row.projectId, row.userId, role)) return;
      state.members.push({
        projectId: row.projectId,
        userId: row.userId,
        role,
        grantedById: row.grantedById ?? null,
        createdAt: new Date(row.createdAt.getTime()),
      });
    },
    async hasMemberRole(_ex, projectId, userId, role) {
      return hasRole(projectId, userId, role);
    },
    async administeredProjectIds(_ex, userId) {
      return state.members
        .filter((row) => row.userId === userId && row.role === "admin")
        .map((row) => row.projectId)
        .sort();
    },
    async memberUserIdsByRole(_ex, projectId, role) {
      return state.members
        .filter((row) => row.projectId === projectId && row.role === role)
        .map((row) => row.userId)
        .sort();
    },
    async replaceMembersByRole(_tx, projectId, role, userIds, grantedById, at) {
      const keep = new Set(userIds);
      state.members = state.members.filter(
        (row) => !(row.projectId === projectId && row.role === role && !keep.has(row.userId)),
      );
      for (const userId of userIds) {
        if (!hasRole(projectId, userId, role)) {
          state.members.push({
            projectId,
            userId,
            role,
            grantedById,
            createdAt: new Date(at.getTime()),
          });
        }
      }
    },
    async removeMembersByRole(_tx, projectId, role, userIds) {
      if (userIds.length === 0) return;
      const drop = new Set(userIds);
      state.members = state.members.filter(
        (row) => !(row.projectId === projectId && row.role === role && drop.has(row.userId)),
      );
    },
    async groupIdsForProject(_ex, projectId) {
      return state.groups
        .filter((row) => row.projectId === projectId)
        .map((row) => row.groupId)
        .sort();
    },
    async replaceGroupsForProject(_tx, projectId, groupIds) {
      state.groups = state.groups.filter((row) => row.projectId !== projectId);
      for (const groupId of groupIds) state.groups.push({ projectId, groupId });
    },
    async viewerCoverageByProject() {
      const counts = new Map<string, number>();
      for (const row of state.members) {
        if (row.role !== "viewer") continue;
        counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
      }
      return counts;
    },
  };
}
