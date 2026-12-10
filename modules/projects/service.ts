import {
  canEdit,
  getProjectAccess,
  getProjectAdmins,
  getProjectCollaborators,
  isProjectAdmin,
  listAdministeredProjectIds,
  listEditable,
  setProjectAccess,
  setProjectAdmins,
  setProjectCollaborators,
  viewerCoverageByProject,
  type GetProjectAccessResult,
  type GetProjectAdminsResult,
  type GetProjectCollaboratorsResult,
  type SetProjectAccessResult,
  type SetProjectAdminsResult,
  type SetProjectCollaboratorsResult,
} from "./acl.ts";
import { PROJECT_UPDATED, type ProjectUpdatedChanges } from "./events.ts";
import { create } from "./create.ts";
import {
  listGroupProjects,
  setGroupProjects,
  type GroupProjectsResult,
} from "./group-visibility.ts";
import { normalizeAvatar, normalizeDisplayName } from "./names.ts";
import { remove } from "./remove.ts";
import type { ProjectRecord } from "./repo.ts";
import { readHead } from "./repository.ts";
import {
  createProjectsContext,
  type Caller,
  type CreateProjectInput,
  type CreateProjectResult,
  type ProjectDetail,
  type ProjectsContext,
  type ProjectsServiceDeps,
  type RemoveProjectResult,
  type UpdateProjectInput,
  type UpdateProjectResult,
} from "./shared.ts";

/**
 * 工程模块的用例：清单、详情、改显示名和头像字在这里，新建在 create.ts，删除在 remove.ts，
 * 一个组的可见工程在 group-visibility.ts。业务规则只住在这四个文件里。
 * 这一行到 300 行是上限，超了就拆，不调限额（任务书 P11）。
 */

export interface ProjectsService {
  /** 看得见的工程，新的在前。只读库，不跑 git，不碰仓库目录（规格 P-08、P-09）。 */
  list(caller: Caller): Promise<ProjectRecord[]>;
  create(
    caller: Caller,
    input: CreateProjectInput,
    traceId?: string | undefined,
  ): Promise<CreateProjectResult>;
  /**
   * 看不见和不存在是同一个回应（规格 P-11）。跑一次 git 读最新提交（规格 P-25）；
   * 读不到就抛，不回一个 `head` 为空的详情（规格 P-26）。
   */
  get(caller: Caller, id: string): Promise<ProjectDetail | undefined>;
  update(
    caller: Caller,
    id: string,
    input: UpdateProjectInput,
    traceId?: string | undefined,
  ): Promise<UpdateProjectResult>;
  /**
   * 删除（规格 P-39 到 P-44，2026-12-02）：只有创建者和管理员；有挡着的情形回 blocked（带全部原因）。
   * 事务里删记录、发事件，提交之后才删仓库目录；目录删不掉只记日志，结果照旧 ok。
   */
  remove(caller: Caller, id: string, traceId?: string | undefined): Promise<RemoveProjectResult>;
  /** 一个组看得见的工程：读（规格 G-01 的表）。组不存在回 not_found。 */
  listGroupProjects(groupId: string): Promise<GroupProjectsResult>;
  /** 一个组看得见的工程：整体替换（规格 G-28）。actorId 是操作者的账号编号。 */
  setGroupProjects(
    actorId: string,
    groupId: string,
    projectIds: string[],
    traceId?: string | undefined,
  ): Promise<GroupProjectsResult>;
  /**
   * 看不看得见一个工程（规格 G-32 的谓词形，2026-11-29 随第 4 片加，T-0028）：只读库、不跑 git，
   * 给会话模块的 13 条按工程的路由和总览用（规格 A-05、A-09：一个子进程都不许起，
   * 现有的 get 会为 head 跑一次 git，当不得这个判定）。不存在也算看不见。
   */
  canSee(caller: Caller, projectId: string): Promise<boolean>;
  /** 工程的短名；不在回 undefined。只读库（规格 A-50：合并提交的说明带工程短名，短名是这个模块的字段）。 */
  slugOf(projectId: string): Promise<string | undefined>;
  /**
   * 短名换工程（2026-12-03 T-0089 只增，设计 09「模块边界」）：兼容面的 `app` 是短名，数据工单模块要问一句
   * 「这个短名是哪个工程」。只读库、不跑 git、不判可见性（看不看得见另问 canSee）；不在回 undefined。
   */
  bySlug(slug: string): Promise<{ id: string } | undefined>;
  /**
   * 每个工程被授权给了多少个用户组（2026-12-06 W2-P2-BE 只增，设计 P2「模块边界」）：
   * 门户生产管理台计算「零组授权告警」用。只读库、不跑 git、不判可见性；未出现的工程即 0 个组。
   */
  groupCoverageByProject(): Promise<Map<string, number>>;
  /** Dev 研发编辑门禁：排除 role = 'viewer'，dev 模式下进一步忽略 project_groups（2026-12-10 T-0115，设计 2A §4.1）。 */
  canEdit(caller: Caller, projectId: string): Promise<boolean>;
  /** Dev 研发可编辑工程清单，次序同 list（2026-12-10 T-0115，设计 2A §4.1）。 */
  listEditable(caller: Caller): Promise<ProjectRecord[]>;
  /** 是否为指定工程的工程管理员（仅查 project_members.role = 'admin'）。 */
  isProjectAdmin(projectId: string, userId: string): Promise<boolean>;
  /** 返回该用户直接担任 role = 'admin' 的全部工程编号（按 projectId 升序）。 */
  listAdministeredProjectIds(userId: string): Promise<string[]>;
  /** 各工程直接授权 Prod 访问用户（role = 'viewer'）的人数映射。 */
  viewerCoverageByProject(): Promise<ReadonlyMap<string, number>>;
  getProjectAdmins(caller: Caller, projectId: string): Promise<GetProjectAdminsResult>;
  setProjectAdmins(
    actorId: string,
    projectId: string,
    userIds: readonly string[],
    traceId?: string | undefined,
  ): Promise<SetProjectAdminsResult>;
  getProjectCollaborators(
    caller: Caller,
    projectId: string,
  ): Promise<GetProjectCollaboratorsResult>;
  setProjectCollaborators(
    caller: Caller,
    projectId: string,
    userIds: readonly string[],
    traceId?: string | undefined,
  ): Promise<SetProjectCollaboratorsResult>;
  getProjectAccess(caller: Caller, projectId: string): Promise<GetProjectAccessResult>;
  setProjectAccess(
    caller: Caller,
    projectId: string,
    input: { groupIds: readonly string[]; userIds: readonly string[] },
    traceId?: string | undefined,
  ): Promise<SetProjectAccessResult>;
}

export function createProjectsService(deps: ProjectsServiceDeps): ProjectsService {
  const ctx = createProjectsContext(deps);
  return {
    list: (caller) => list(ctx, caller),
    create: (caller, input, traceId) => create(ctx, caller, input, traceId),
    get: (caller, id) => get(ctx, caller, id),
    update: (caller, id, input, traceId) => update(ctx, caller, id, input, traceId),
    remove: (caller, id, traceId) => remove(ctx, caller, id, traceId),
    listGroupProjects: (groupId) => listGroupProjects(ctx, groupId),
    setGroupProjects: (actorId, groupId, projectIds, traceId) =>
      setGroupProjects(ctx, actorId, groupId, projectIds, traceId),
    canSee: (caller, projectId) => canSee(ctx, caller, projectId),
    slugOf: (projectId) => slugOf(ctx, projectId),
    bySlug: async (slug) => {
      const record = await ctx.deps.repo.findBySlug(ctx.deps.db, slug);
      return record === undefined ? undefined : { id: record.id };
    },
    groupCoverageByProject: () => ctx.deps.repo.groupCoverageByProject(ctx.deps.db),
    canEdit: (caller, projectId) => canEdit(ctx, caller, projectId),
    listEditable: (caller) => listEditable(ctx, caller),
    isProjectAdmin: (projectId, userId) => isProjectAdmin(ctx, projectId, userId),
    listAdministeredProjectIds: (userId) => listAdministeredProjectIds(ctx, userId),
    viewerCoverageByProject: () => viewerCoverageByProject(ctx),
    getProjectAdmins: (caller, projectId) => getProjectAdmins(ctx, caller, projectId),
    setProjectAdmins: (actorId, projectId, userIds, traceId) =>
      setProjectAdmins(ctx, actorId, projectId, userIds, traceId),
    getProjectCollaborators: (caller, projectId) => getProjectCollaborators(ctx, caller, projectId),
    setProjectCollaborators: (caller, projectId, userIds, traceId) =>
      setProjectCollaborators(ctx, caller, projectId, userIds, traceId),
    getProjectAccess: (caller, projectId) => getProjectAccess(ctx, caller, projectId),
    setProjectAccess: (caller, projectId, input, traceId) =>
      setProjectAccess(ctx, caller, projectId, input, traceId),
  };
}

/** 看不看得见（规格 G-32）：管理员全部；否则创建者是我，或我的任何一个组看得见。不存在的工程看不见。 */
async function canSee(ctx: ProjectsContext, caller: Caller, projectId: string): Promise<boolean> {
  const record = await ctx.deps.repo.visibleById(ctx.deps.db, projectId, ctx.deps.canSee(caller));
  return record !== undefined;
}

/** 短名（规格 A-50 的来源）。只按编号读一条，不看可见性：调用方是平台自己（合并提交的说明）。 */
async function slugOf(ctx: ProjectsContext, projectId: string): Promise<string | undefined> {
  const record = await ctx.deps.repo.findById(ctx.deps.db, projectId);
  return record?.slug;
}

async function list(ctx: ProjectsContext, caller: Caller): Promise<ProjectRecord[]> {
  const { deps } = ctx;
  // 清单不跑 git：旧系统每个工程跑 3 到 4 次，页面每 5 秒重取一次（规格 P-09 的来源）。
  // 可见性交出范围，仓储照它在库里过滤（规格 G-32）。
  return deps.repo.listVisible(deps.db, deps.canSee(caller));
}

async function get(
  ctx: ProjectsContext,
  caller: Caller,
  id: string,
): Promise<ProjectDetail | undefined> {
  const { deps } = ctx;
  // 看不见和不存在回得一样，由处理函数回同一个 404（规格 P-11）。
  const record = await deps.repo.visibleById(deps.db, id, deps.canSee(caller));
  if (record === undefined) return undefined;
  const head = await readHead({ root: deps.root, id, git: deps.git });
  return { project: record, head };
}

/** 改显示名和头像字（规格 P-29 到 P-33）。查的顺序：看不看得见、能不能改、有没有变。 */
async function update(
  ctx: ProjectsContext,
  caller: Caller,
  id: string,
  input: UpdateProjectInput,
  traceId: string | undefined,
): Promise<UpdateProjectResult> {
  const { deps } = ctx;
  const record = await deps.repo.visibleById(deps.db, id, ctx.editScope(caller));
  if (record === undefined) return { kind: "not_found" };
  // 2026-12-10 T-0115（E1-S4）：仅系统管理员或本工程管理员能改；可见但非本工程管理员回 403 projects_forbidden（规格 P-29）。
  if (!caller.isAdmin && !(await deps.repo.hasMemberRole(deps.db, id, caller.id, "admin"))) {
    return { kind: "forbidden" };
  }

  const displayName =
    input.displayName === undefined ? record.displayName : normalizeDisplayName(input.displayName);
  const avatar = input.avatar === undefined ? record.avatar : normalizeAvatar(input.avatar);
  const changes = changesOf(record, { displayName, avatar });
  // 没变就不动：不更新更新时间，不发事件（规格 P-31）。
  if (changes === undefined) return { kind: "ok", project: record };

  const at = ctx.now();
  const project = await deps.db.transaction(async (tx) => {
    await deps.repo.updateProfile(tx, id, { displayName, avatar }, at);
    await ctx.emit(
      tx,
      PROJECT_UPDATED,
      id,
      { projectId: id, slug: record.slug, actorId: caller.id, changes },
      traceId,
    );
    return { ...record, displayName, avatar, updatedAt: at };
  });
  return { kind: "ok", project };
}

/** 真变了的键，每个带 from 和 to；一个都没变回 undefined（规格事件表、P-31）。 */
function changesOf(
  record: ProjectRecord,
  next: { displayName: string; avatar: string },
): ProjectUpdatedChanges | undefined {
  const changes: ProjectUpdatedChanges = {};
  if (next.displayName !== record.displayName) {
    changes.displayName = { from: record.displayName, to: next.displayName };
  }
  if (next.avatar !== record.avatar) changes.avatar = { from: record.avatar, to: next.avatar };
  return changes.displayName === undefined && changes.avatar === undefined ? undefined : changes;
}
