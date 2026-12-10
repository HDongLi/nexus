import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  createProjectAclRepo,
  type NewProjectMember,
  type ProjectAclRepo,
  type ProjectMemberRecord,
} from "./repo-acl.ts";
import {
  PROJECT_MEMBER_ROLES,
  projectGroups,
  projectMembers,
  projects,
  type ProjectMemberRole,
} from "./schema.ts";
import { SLUG_PATTERN } from "./slug.ts";

/**
 * 可见性的「范围」：仓储照它在库里过滤（设计 03「工程模块这一侧」，规格 G-32；2026-12-10 T-0115 扩展 roles）。
 * 系统管理员是全部；否则「project_members 命中允许角色（缺省三角色全含，Dev 编辑范围排除 viewer）」或者「project_groups 命中 groupIds」。
 * 保留字段名 creatorId 表示调用者账号编号，兼容既有测试的恒假范围替身。
 */
export type VisibilityScope =
  | { kind: "all" }
  | {
      kind: "filtered";
      creatorId: string;
      groupIds: string[];
      roles?: readonly ProjectMemberRole[];
    };

/**
 * 本模块写 SQL 的地方（铁律 4，工程级成员 SQL 拆在姊妹文件 repo-acl.ts）。做成接口是为了能单独换成假的来测用例，
 * 也能在写入后故意抛错来验「回到什么都没发生过」（规格 P-20）。每个方法都收一个执行者：连接池，或者调用方打开的事务。
 */

export type ProjectRecord = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type { NewProjectMember, ProjectAclRepo, ProjectMemberRecord };

/**
 * 可见性的范围拼成 SQL 里的条件（规格 G-32；2026-12-10 T-0115 改为基于 project_members + project_groups）：
 * 系统管理员（all）不加条件；否则查 project_members（按允许的角色子集）或 project_groups（按调用者所属组）。
 */
function scopeCondition(ex: Executor, scope: VisibilityScope): SQL | undefined {
  if (scope.kind === "all") return undefined;
  const roles = scope.roles ?? PROJECT_MEMBER_ROLES;
  const conditions: SQL[] = [];
  if (roles.length > 0) {
    const byMember = ex
      .select({ id: projectMembers.projectId })
      .from(projectMembers)
      .where(
        and(eq(projectMembers.userId, scope.creatorId), inArray(projectMembers.role, [...roles])),
      );
    conditions.push(inArray(projects.id, byMember));
  }
  if (scope.groupIds.length > 0) {
    // 子查询：关系表里有我的任何一个组的那些工程。
    const visible = ex
      .select({ id: projectGroups.projectId })
      .from(projectGroups)
      .where(inArray(projectGroups.groupId, scope.groupIds));
    conditions.push(inArray(projects.id, visible));
  }
  if (conditions.length === 0) return sql`false`;
  return conditions.length === 1 ? conditions[0] : or(...conditions);
}

export interface ProjectRepo extends ProjectAclRepo {
  findBySlug(ex: Executor, slug: string): Promise<ProjectRecord | undefined>;
  findById(ex: Executor, id: string): Promise<ProjectRecord | undefined>;
  /** 全部记录，新的在前：创建时间降序，同一时刻的按编号降序（规格 P-08）。测试用来对账。 */
  listAll(ex: Executor): Promise<ProjectRecord[]>;
  /** 照可见性范围过滤的清单，次序同 listAll（规格 G-32）。 */
  listVisible(ex: Executor, scope: VisibilityScope): Promise<ProjectRecord[]>;
  /** 一条记录，且调用者的范围看得见它；看不见或不存在都回 undefined（规格 P-11、G-32）。 */
  visibleById(ex: Executor, id: string, scope: VisibilityScope): Promise<ProjectRecord | undefined>;
  /** 同 visibleById，按短名找：Git 端点用（规格 GA-01、GA-13）。 */
  visibleBySlug(
    ex: Executor,
    slug: string,
    scope: VisibilityScope,
  ): Promise<ProjectRecord | undefined>;
  insert(ex: Executor, row: NewProject): Promise<ProjectRecord>;
  /** 改显示名和头像字，顺手把更新时间挪到 at。 */
  updateProfile(
    ex: Executor,
    id: string,
    profile: { displayName: string; avatar: string },
    at: Date,
  ): Promise<void>;
  /**
   * 删掉一条工程记录（规格 P-42）：可见性关系、停用的发布绑定由 `ON DELETE CASCADE` 在同一条语句里跟着走，
   * 用例不另写删除。回 false 是 0 行——查完到删完之间被别人删了。发布记录上指向工程的引用约束已去掉（设计 08「表与约束」），
   * 所以这条路上还能被库拒绝的只剩「在途的发布占着一条停用的绑定」，由用例翻译。
   */
  delete(tx: Tx, id: string): Promise<boolean>;
  /** 这些编号里真实存在的工程（规格 G-27）。回存在的编号本身。 */
  existingIds(ex: Executor, ids: string[]): Promise<string[]>;

  /** 一个组看得见的工程编号，按编号排（规格 G-01 的表）。 */
  projectIdsForGroup(ex: Executor, groupId: string): Promise<string[]>;
  /** 整体替换一个组看得见的工程：先删光再插回去（规格 G-28）。 */
  replaceProjectsForGroup(tx: Tx, groupId: string, projectIds: string[]): Promise<void>;
  /** 给工程挂上组（建工程自动挂，规格 G-34）；已经挂上的忽略。 */
  insertProjectGroups(tx: Tx, groupId: string, projectIds: string[]): Promise<void>;
  /**
   * 每个工程被授权了几个用户组（2026-12-06 W2-P2-BE 只增，设计 P2「模块边界」）：
   * 只含至少被 1 个组授权的工程；零组工程不在返回的 Map 中。只读库。
   */
  groupCoverageByProject(ex: Executor): Promise<Map<string, number>>;
}

export function createProjectsRepo(): ProjectRepo {
  const order = [desc(projects.createdAt), desc(projects.id)] as const;
  return {
    ...createProjectAclRepo(),
    async findBySlug(ex, slug) {
      const rows = await ex.select().from(projects).where(eq(projects.slug, slug));
      return rows[0];
    },
    async findById(ex, id) {
      const rows = await ex.select().from(projects).where(eq(projects.id, id));
      return rows[0];
    },
    async listAll(ex) {
      // 先按创建时间、再按编号：编号是随机生成的，同一毫秒建的两个工程也有确定的先后，清单不会两次刷新换位置。
      return ex
        .select()
        .from(projects)
        .orderBy(...order);
    },
    async listVisible(ex, scope) {
      const condition = scopeCondition(ex, scope);
      const query = ex
        .select()
        .from(projects)
        .orderBy(...order);
      return condition === undefined ? query : query.where(condition);
    },
    async visibleById(ex, id, scope) {
      const condition = scopeCondition(ex, scope);
      const where =
        condition === undefined ? eq(projects.id, id) : and(eq(projects.id, id), condition);
      const rows = await ex.select().from(projects).where(where);
      return rows[0];
    },
    async visibleBySlug(ex, slug, scope) {
      // 短名不合规则的不来查库：处理函数在形状那一步就拦了（规格 GA-02、GA-13）。
      if (!SLUG_PATTERN.test(slug)) return undefined;
      const condition = scopeCondition(ex, scope);
      const where =
        condition === undefined ? eq(projects.slug, slug) : and(eq(projects.slug, slug), condition);
      const rows = await ex.select().from(projects).where(where);
      return rows[0];
    },
    async insert(ex, row) {
      const rows = await ex.insert(projects).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("工程写进去了却读不回来");
      return inserted;
    },
    async updateProfile(ex, id, profile, at) {
      await ex
        .update(projects)
        .set({ displayName: profile.displayName, avatar: profile.avatar, updatedAt: at })
        .where(eq(projects.id, id));
    },
    async delete(tx, id) {
      // 无参的 returning：带列选择的 returning 是重载，在两种事务类型的并集上解析不出来（发布模块实测过）。
      const rows = await tx.delete(projects).where(eq(projects.id, id)).returning();
      return rows.length > 0;
    },
    async existingIds(ex, ids) {
      if (ids.length === 0) return [];
      const rows = await ex
        .select({ id: projects.id })
        .from(projects)
        .where(inArray(projects.id, ids));
      return rows.map((row) => row.id);
    },
    async projectIdsForGroup(ex, groupId) {
      const rows = await ex
        .select({ projectId: projectGroups.projectId })
        .from(projectGroups)
        .where(eq(projectGroups.groupId, groupId))
        .orderBy(asc(projectGroups.projectId));
      return rows.map((row) => row.projectId);
    },
    async replaceProjectsForGroup(tx, groupId, projectIds) {
      await tx.delete(projectGroups).where(eq(projectGroups.groupId, groupId));
      if (projectIds.length > 0) {
        await tx
          .insert(projectGroups)
          .values(projectIds.map((projectId) => ({ groupId, projectId })));
      }
    },
    async insertProjectGroups(tx, groupId, projectIds) {
      if (projectIds.length === 0) return;
      await tx
        .insert(projectGroups)
        .values(projectIds.map((projectId) => ({ groupId, projectId })))
        .onConflictDoNothing();
    },
    async groupCoverageByProject(ex) {
      const rows = await ex
        .select({ projectId: projectGroups.projectId, count: sql<number>`count(*)::int` })
        .from(projectGroups)
        .groupBy(projectGroups.projectId);
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.projectId, row.count);
      return counts;
    },
  };
}
