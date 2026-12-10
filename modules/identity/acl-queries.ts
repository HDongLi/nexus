import type { Db } from "@nexus/db";
import {
  createIdentityAclRepo,
  type IdentityAclRepo,
  type IdentityGroupSummary,
} from "./repo-acl.ts";

/**
 * 面向工程级访问控制（/projects/{id}/access、collaborators、admins）的只读查询口（2026-12-10 T-0115，设计 2A §5.1）。
 * 不暴露任何新 HTTP 路由、不破坏 GET /api/v1/groups 的 admin 门禁，且零触碰 identity/service.ts 与 repo.ts。
 */

export interface IdentityAclQueries {
  /** 按 name 升序返回全部用户组摘要（id、name、memberCount，不含组员名单）。 */
  listGroupSummaries(): Promise<IdentityGroupSummary[]>;
  /** 批量校验所有 groupId 在 identity_groups 中存在。 */
  groupsExist(groupIds: readonly string[]): Promise<boolean>;
  /** 批量校验所有 userId 在 identity_users 中存在。 */
  usersExist(userIds: readonly string[]): Promise<boolean>;
}

export function createIdentityAclQueries(
  db: Db,
  repo: IdentityAclRepo = createIdentityAclRepo(),
): IdentityAclQueries {
  return {
    listGroupSummaries: () => repo.listGroupSummaries(db),
    groupsExist: (groupIds) => repo.groupsExist(db, groupIds),
    usersExist: (userIds) => repo.usersExist(db, userIds),
  };
}

export type { IdentityAclRepo, IdentityGroupSummary };
