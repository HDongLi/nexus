import type { Executor, Tx } from "@nexus/db";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { projectGroups, projectMembers, type ProjectMemberRole } from "./schema.ts";

/**
 * 工程级人员角色（project_members）与按工程维度替换访问组（project_groups）的 SQL 仓储（2026-12-10 T-0115，设计 2A §7.1）。
 * 拆入 repo-acl.ts（遵守架构闸 repo-* 命名约束），让 repo.ts 远离 400 行上限。
 */

export type ProjectMemberRecord = typeof projectMembers.$inferSelect;
export type NewProjectMember = typeof projectMembers.$inferInsert;

export interface ProjectAclRepo {
  /** 写入一条工程成员角色记录；已存在同复合主键时幂等跳过。 */
  insertMember(ex: Executor, row: NewProjectMember): Promise<void>;
  /** 指定用户是否持有指定工程的某个角色。 */
  hasMemberRole(
    ex: Executor,
    projectId: string,
    userId: string,
    role: ProjectMemberRole,
  ): Promise<boolean>;
  /** 指定用户直接担任 role = 'admin' 的全部工程编号，按工程编号升序。 */
  administeredProjectIds(ex: Executor, userId: string): Promise<string[]>;
  /** 指定工程在某角色下的全部用户编号，按用户编号升序。 */
  memberUserIdsByRole(ex: Executor, projectId: string, role: ProjectMemberRole): Promise<string[]>;
  /**
   * 替换指定工程某个角色下的成员集合：保留未移除成员原有的 granted_by_id 与 created_at，
   * 仅删除被移除的成员并幂等补入新增成员。其余角色（如 editor 与 viewer）互不干扰。
   */
  replaceMembersByRole(
    tx: Tx,
    projectId: string,
    role: ProjectMemberRole,
    userIds: readonly string[],
    grantedById: string,
    at: Date,
  ): Promise<void>;
  /** 移除指定工程某角色下的给定用户行（例如晋升为 admin 时清理重叠的 editor 行）。 */
  removeMembersByRole(
    tx: Tx,
    projectId: string,
    role: ProjectMemberRole,
    userIds: readonly string[],
  ): Promise<void>;
  /** 指定工程绑定的全部访问用户组编号，按组编号升序。 */
  groupIdsForProject(ex: Executor, projectId: string): Promise<string[]>;
  /** 按工程维度整体替换访问用户组集合（仅改写本工程在 project_groups 中的行）。 */
  replaceGroupsForProject(tx: Tx, projectId: string, groupIds: readonly string[]): Promise<void>;
  /** 各工程直接授权 Prod 访问用户（role = 'viewer'）的人数映射；0 人的工程不在返回 Map 中。 */
  viewerCoverageByProject(ex: Executor): Promise<Map<string, number>>;
}

export function createProjectAclRepo(): ProjectAclRepo {
  return {
    async insertMember(ex, row) {
      await ex.insert(projectMembers).values(row).onConflictDoNothing();
    },
    async hasMemberRole(ex, projectId, userId, role) {
      const rows = await ex
        .select({ userId: projectMembers.userId })
        .from(projectMembers)
        .where(
          and(
            eq(projectMembers.projectId, projectId),
            eq(projectMembers.userId, userId),
            eq(projectMembers.role, role),
          ),
        );
      return rows.length > 0;
    },
    async administeredProjectIds(ex, userId) {
      const rows = await ex
        .select({ projectId: projectMembers.projectId })
        .from(projectMembers)
        .where(and(eq(projectMembers.userId, userId), eq(projectMembers.role, "admin")))
        .orderBy(asc(projectMembers.projectId));
      return rows.map((row) => row.projectId);
    },
    async memberUserIdsByRole(ex, projectId, role) {
      const rows = await ex
        .select({ userId: projectMembers.userId })
        .from(projectMembers)
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.role, role)))
        .orderBy(asc(projectMembers.userId));
      return rows.map((row) => row.userId);
    },
    async replaceMembersByRole(tx, projectId, role, userIds, grantedById, at) {
      const roleMatch = and(eq(projectMembers.projectId, projectId), eq(projectMembers.role, role));
      if (userIds.length === 0) {
        await tx.delete(projectMembers).where(roleMatch);
        return;
      }
      await tx
        .delete(projectMembers)
        .where(and(roleMatch, notInArray(projectMembers.userId, [...userIds])));
      await tx
        .insert(projectMembers)
        .values(
          userIds.map((userId) => ({
            projectId,
            userId,
            role,
            grantedById,
            createdAt: at,
          })),
        )
        .onConflictDoNothing();
    },
    async removeMembersByRole(tx, projectId, role, userIds) {
      if (userIds.length === 0) return;
      await tx
        .delete(projectMembers)
        .where(
          and(
            eq(projectMembers.projectId, projectId),
            eq(projectMembers.role, role),
            inArray(projectMembers.userId, [...userIds]),
          ),
        );
    },
    async groupIdsForProject(ex, projectId) {
      const rows = await ex
        .select({ groupId: projectGroups.groupId })
        .from(projectGroups)
        .where(eq(projectGroups.projectId, projectId))
        .orderBy(asc(projectGroups.groupId));
      return rows.map((row) => row.groupId);
    },
    async replaceGroupsForProject(tx, projectId, groupIds) {
      await tx.delete(projectGroups).where(eq(projectGroups.projectId, projectId));
      if (groupIds.length > 0) {
        await tx.insert(projectGroups).values(groupIds.map((groupId) => ({ projectId, groupId })));
      }
    },
    async viewerCoverageByProject(ex) {
      const rows = await ex
        .select({ projectId: projectMembers.projectId, count: sql<number>`count(*)::int` })
        .from(projectMembers)
        .where(eq(projectMembers.role, "viewer"))
        .groupBy(projectMembers.projectId);
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.projectId, row.count);
      return counts;
    },
  };
}
