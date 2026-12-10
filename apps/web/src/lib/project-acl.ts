import type { ApiFailure, paths } from "@nexus/api-client";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import { isUuid, type Person } from "./people.ts";

type AdministeredOk = NonNullable<
  paths["/api/v1/projects/administered"]["get"]["responses"][200]
>["content"]["application/json"];
type ProjectAdminsOk = NonNullable<
  paths["/api/v1/projects/{projectId}/admins"]["get"]["responses"][200]
>["content"]["application/json"];
type ProjectCollaboratorsOk = NonNullable<
  paths["/api/v1/projects/{projectId}/collaborators"]["get"]["responses"][200]
>["content"]["application/json"];
type ProjectAccessOk = NonNullable<
  paths["/api/v1/projects/{projectId}/access"]["get"]["responses"][200]
>["content"]["application/json"];
type SetProjectAccessOk = NonNullable<
  paths["/api/v1/projects/{projectId}/access"]["put"]["responses"][200]
>["content"]["application/json"];

/**
 * 两级管理员与双面工程赋权的契约类型与纯函数（2026-12-10 T-0116，设计 2A §6.1、§8.1）。
 * 所有接口结构均源自生成的 @nexus/api-client，页面不手写路径与契约字段。
 */
export type AdministeredProjectsList = NonNullable<AdministeredOk>;
export type ProjectAdminsSnapshot = NonNullable<ProjectAdminsOk>;
export type ProjectCollaboratorsSnapshot = NonNullable<ProjectCollaboratorsOk>;
export type ProjectAccessSnapshot = NonNullable<ProjectAccessOk>;
export type ProjectAccessUpdateResult = NonNullable<SetProjectAccessOk>;
export type AvailableGroupSummary = ProjectAccessSnapshot["availableGroups"][number];

/** 按显示名或用户名忽略大小写筛选在册人员。 */
export function filterPeopleByQuery(people: readonly Person[], query: string): Person[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...people];
  return people.filter(
    (person) =>
      person.username.toLowerCase().includes(needle) ||
      person.displayName.toLowerCase().includes(needle),
  );
}

/** 按用户组名称忽略大小写筛选可选访问组。 */
export function filterGroupsByQuery(
  groups: readonly AvailableGroupSummary[],
  query: string,
): AvailableGroupSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...groups];
  return groups.filter((group) => group.name.toLowerCase().includes(needle));
}

/** 在不重复的编号集合中切换单个编号的选中状态。 */
export function toggleIdSelection(current: readonly string[], targetId: string): string[] {
  if (current.includes(targetId)) {
    return current.filter((id) => id !== targetId);
  }
  return [...current, targetId];
}

/** 比较两组编号在去重后的集合意义上是否一致。 */
export function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const id of leftSet) {
    if (!rightSet.has(id)) return false;
  }
  return true;
}

/** 工程至少须保留 1 名工程管理员，仅当当前人数大于 1 时允许移除指定管理员。 */
export function canRemoveProjectAdmin(adminIds: readonly string[], targetId: string): boolean {
  return adminIds.includes(targetId) && adminIds.length > 1;
}

/** 判断目标管理员集合是否移除了任一原有工程管理员（用于提示权限移交后果）。 */
export function hasRemovedProjectAdmins(
  beforeIds: readonly string[],
  nextIds: readonly string[],
): boolean {
  const nextSet = new Set(nextIds);
  return beforeIds.some((id) => !nextSet.has(id));
}

/** 生产管理台应用行的「访问组 + 直接用户」覆盖摘要文案。 */
export function formatProdAccessSummary(groupCount: number, directUserCount?: number): string {
  const users = directUserCount ?? 0;
  return `已授权 ${String(groupCount)} 个用户组 · ${String(users)} 名直接用户`;
}

export interface ProdSearch {
  project?: string;
}

/** 解析 `/prod?project=<uuid>` 深链参数（从应用大厅卡片快捷跳入指定工程访问授权）。 */
export function parseProdSearch(search: Record<string, unknown>): ProdSearch {
  if (typeof search.project === "string" && isUuid(search.project.trim())) {
    return { project: search.project.trim() };
  }
  return {};
}

/** 工程级权限接口失败文案（与 lib/failure.ts 解耦，不增加 failure.ts 行数）。 */
export function explainProjectAclFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  if (failure.code === "projects_forbidden") {
    return {
      title: "权限不够",
      detail: "只有系统管理员或本工程管理员可以管理这个工程的协作与访问权限。",
    };
  }
  return explainFailure(failure, details);
}
