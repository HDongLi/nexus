import type { Executor } from "@nexus/db";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { identityGroupMembers, identityGroups, identityUsers } from "./schema.ts";

/**
 * 面向跨模块工程级权限治理的窄只读 SQL 查询（2026-12-10 T-0115，设计 2A §5.1）。
 * 独立放在 repo-acl.ts（符合架构闸 repo-* 仓储命名约束），零修改已贴近行数红线的 repo.ts。
 */

export interface IdentityGroupSummary {
  id: string;
  name: string;
  memberCount: number;
}

export interface IdentityAclRepo {
  /** 按组名升序返回用户组摘要（仅含组 ID、组名与成员人数，不含组员明细）。 */
  listGroupSummaries(ex: Executor): Promise<IdentityGroupSummary[]>;
  /** 批量核验给定组 ID 集合全部存在于 identity_groups；空数组恒为 true。 */
  groupsExist(ex: Executor, groupIds: readonly string[]): Promise<boolean>;
  /** 批量核验给定用户 ID 集合全部存在于 identity_users；空数组恒为 true。 */
  usersExist(ex: Executor, userIds: readonly string[]): Promise<boolean>;
}

export function createIdentityAclRepo(): IdentityAclRepo {
  return {
    async listGroupSummaries(ex) {
      const rows = await ex
        .select({
          id: identityGroups.id,
          name: identityGroups.name,
          memberCount: sql<number>`count(${identityGroupMembers.userId})::int`,
        })
        .from(identityGroups)
        .leftJoin(identityGroupMembers, eq(identityGroups.id, identityGroupMembers.groupId))
        .groupBy(identityGroups.id, identityGroups.name)
        .orderBy(asc(identityGroups.name), asc(identityGroups.id));
      return rows;
    },
    async groupsExist(ex, groupIds) {
      const unique = [...new Set(groupIds)];
      if (unique.length === 0) return true;
      const rows = await ex
        .select({ id: identityGroups.id })
        .from(identityGroups)
        .where(inArray(identityGroups.id, unique));
      return rows.length === unique.length;
    },
    async usersExist(ex, userIds) {
      const unique = [...new Set(userIds)];
      if (unique.length === 0) return true;
      const rows = await ex
        .select({ id: identityUsers.id })
        .from(identityUsers)
        .where(inArray(identityUsers.id, unique));
      return rows.length === unique.length;
    },
  };
}
