import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { listAdministeredBinding, projectAclBindings } from "./acl-bindings.ts";
import { deleteBlockedMessage, projectsErrorCodes } from "./codes.ts";
import { createGitEndpoint, type GitEndpoint } from "./git-endpoint.ts";
import type { ProjectRecord } from "./repo.ts";
import {
  createRoute,
  deleteRoute,
  detailRoute,
  getGroupProjectsRoute,
  listRoute,
  setGroupProjectsRoute,
  updateRoute,
} from "./routes.ts";
import { createProjectsService, type ProjectsService } from "./service.ts";
import type { Caller, ProjectsServiceDeps } from "./shared.ts";

/** 模块交给应用挂载的东西：绑好处理函数的路由，加用例，加 Git 端点自己的一套（设计 07「模块边界」）。 */
export interface ProjectsModule {
  bindings: readonly AnyRouteBinding[];
  service: ProjectsService;
  /** 克隆与推送的端点：不走 route()、不进接口文档，由应用挂在 /git 下（规格 GA-02）。 */
  git: GitEndpoint;
}

/**
 * 看不见和不存在的回应逐字相同，所以两者走同一句话、同一个码（规格 P-11）。
 * 旧系统回 403 并说明它不在你的归属里，等于告诉人「这个工程存在」（规格 P-11 的来源）。
 */
const NOT_FOUND_MESSAGE = "没有这个工程";

/** 记录怎么回给调用方：恰好七个键，时间转成带时区的 ISO 8601。里面没有服务器上的路径（规格 P-05）。 */
export function toProject(record: ProjectRecord) {
  return {
    id: record.id,
    slug: record.slug,
    displayName: record.displayName,
    avatar: record.avatar,
    createdById: record.createdById,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，
 * 依赖方向检查会拦下伸进来的手。处理函数只做三件事：解析入参、调用用例、把结果交回去。
 */
export function createProjectsModule(deps: ProjectsServiceDeps): ProjectsModule {
  const service = createProjectsService(deps);
  // 调用者带上他所属的用户组编号：访问闸在认证时放进上下文（规格 G-34），模块不调身份模块（规格 G-31）。
  const caller = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);

  return {
    service,
    git: createGitEndpoint(deps),
    bindings: [
      bind(listRoute, async (c) => {
        const projects = await service.list(caller(c));
        return c.json({ projects: projects.map(toProject) }, 200);
      }),
      bind(createRoute, async (c) => {
        const result = await service.create(caller(c), c.req.valid("json"), c.get("requestId"));
        if (result.kind === "ok") return c.json({ project: toProject(result.project) }, 201);
        if (result.kind === "slug_taken") {
          return fail(c, 409, projectsErrorCodes.slugTaken, "这个短名已经被占用了，换一个");
        }
        // 失败的原因（多半带服务器上的路径）只进日志，这里回一句人话（规格 P-05）。
        return fail(
          c,
          500,
          projectsErrorCodes.creationFailed,
          "工程没建起来，什么都没留下。稍后再试；还不行就带上请求号找管理员",
        );
      }),
      // 静态段 /projects/administered 必须排在 /projects/{projectId} 之前，避免被参数段误截为 400（2026-12-10 T-0115，设计 2A §6.1）。
      listAdministeredBinding(service),
      bind(detailRoute, async (c) => {
        const found = await service.get(caller(c), c.req.valid("param").projectId);
        if (!found) return notFound(c);
        return c.json({ project: { ...toProject(found.project), head: found.head } }, 200);
      }),
      bind(updateRoute, async (c) => {
        const result = await service.update(
          caller(c),
          c.req.valid("param").projectId,
          c.req.valid("json"),
          c.get("requestId"),
        );
        if (result.kind === "ok") return c.json({ project: toProject(result.project) }, 200);
        if (result.kind === "forbidden") {
          return fail(
            c,
            403,
            projectsErrorCodes.forbidden,
            "只有系统管理员或本工程管理员能改这个工程",
          );
        }
        return notFound(c);
      }),
      // 删除（规格 P-39 到 P-44，2026-12-02）：403 说的是「删除」不是「改」；409 把全部原因放进 details.reasons，
      // 页面照它逐条说，不靠拆句子（规格 P-41）。看不见、不存在、查完到删完之间被别人删了，都是同一个 404。
      bind(deleteRoute, async (c) => {
        const result = await service.remove(
          caller(c),
          c.req.valid("param").projectId,
          c.get("requestId"),
        );
        if (result.kind === "ok") return c.json({ ok: true }, 200);
        if (result.kind === "forbidden") {
          return fail(
            c,
            403,
            projectsErrorCodes.forbidden,
            "只有系统管理员或本工程管理员能删除这个工程",
          );
        }
        if (result.kind === "blocked") {
          return fail(
            c,
            409,
            projectsErrorCodes.deleteBlocked,
            deleteBlockedMessage(result.reasons),
            { reasons: result.reasons },
          );
        }
        return notFound(c);
      }),
      ...projectAclBindings(service, caller, notFound),
      bind(getGroupProjectsRoute, async (c) => {
        const result = await service.listGroupProjects(c.req.valid("param").groupId);
        if (result.kind === "ok") return c.json({ projectIds: result.projectIds }, 200);
        return notFound(c);
      }),
      bind(setGroupProjectsRoute, async (c) => {
        const result = await service.setGroupProjects(
          requireUser(c).id,
          c.req.valid("param").groupId,
          c.req.valid("json").projectIds,
          c.get("requestId"),
        );
        if (result.kind === "ok" || result.kind === "no_change") {
          return c.json({ projectIds: result.projectIds }, 200);
        }
        if (result.kind === "unknown_project") {
          return fail(c, 400, "invalid_request", "工程编号里有不存在的");
        }
        return notFound(c);
      }),
    ],
  };
}

export { projectsContract } from "./routes.ts";
export { DELETE_BLOCKERS, projectsErrorCodes } from "./codes.ts";
export type { DeleteBlocker } from "./codes.ts";
export { createProjectsRepo } from "./repo.ts";
export { createProjectsService } from "./service.ts";
// 缺省的可见性范围与双面编辑范围（2026-11-28 起导出 callerScope；2026-12-10 T-0115 增 devCallerScope 与 editCallerScope）。
export { callerScope, devCallerScope, editCallerScope } from "./shared.ts";
export { createGitRunner, GIT_IDENTITY, GIT_TIMEOUT_MS, GitError } from "./git.ts";
export type { GitOutput, GitRunner, GitRunnerOptions } from "./git.ts";
export { DEFAULT_BRANCH, INITIAL_FILES } from "./initial-files.ts";
export { eraseRepository, projectRepoPath, renameRepository } from "./repository.ts";
export type { EraseRepository, EraseResult, EraseStep, ProjectHead } from "./repository.ts";
export {
  PROJECT_MEMBER_ROLES,
  projectGroups,
  projectMembers,
  projects,
  type ProjectMemberRole,
} from "./schema.ts";
// 2026-11-30 第 6 片第二波（T-0052，设计 06b「表」）：加导出 projects 表定义——发布模块的绑定表和发布记录
// 对它建引用约束（不许删，规格 RL-22）。引用的是出口导出的表定义，不伸进 schema.ts（ADR 0006 决定 1；
// 同第 5 片给队列加导出 sandboxes 的先例）。只增，已有的导出一字没动。
export type {
  NewProject,
  NewProjectMember,
  ProjectAclRepo,
  ProjectMemberRecord,
  ProjectRecord,
  ProjectRepo,
} from "./repo.ts";
export type { ProjectsService } from "./service.ts";
export type { GroupProjectsResult } from "./group-visibility.ts";
export type {
  GetProjectAccessResult,
  GetProjectAdminsResult,
  GetProjectCollaboratorsResult,
  SetProjectAccessResult,
  SetProjectAdminsResult,
  SetProjectCollaboratorsResult,
} from "./acl.ts";
export {
  GIT_PUSHED,
  PROJECT_ACCESS_CHANGED,
  PROJECT_ADMINS_CHANGED,
  PROJECT_COLLABORATORS_CHANGED,
  PROJECT_CREATED,
  PROJECT_DELETED,
  PROJECT_UPDATED,
  VISIBILITY_CHANGED,
  gitPushedPayload,
  projectAccessChangedPayload,
  projectAdminsChangedPayload,
  projectCollaboratorsChangedPayload,
  projectCreatedPayload,
  projectDeletedPayload,
  projectUpdatedPayload,
  visibilityChangedPayload,
} from "./events.ts";
export type {
  GitPushedPayload,
  ProjectAccessChangedPayload,
  ProjectAdminsChangedPayload,
  ProjectCollaboratorsChangedPayload,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectUpdatedPayload,
  VisibilityChangedPayload,
} from "./events.ts";
export type {
  Caller,
  GroupExists,
  ProjectGroupSummary,
  ProjectIdentityQueries,
  Visibility,
} from "./shared.ts";
// 范围的形状跟着仓储走（repo.ts 定义，shared.ts 的判定交出它）；转出口给测试换桩用。
export type { VisibilityScope } from "./repo.ts";
export type {
  CreateProjectInput,
  CreateProjectResult,
  DeleteCounts,
  GitLimits,
  ProjectDeletionChecks,
  ProjectDetail,
  ProjectsLog,
  ProjectsServiceDeps,
  RemoveProjectResult,
  UpdateProjectInput,
  UpdateProjectResult,
} from "./shared.ts";
export { DEFAULT_GIT_LIMITS } from "./shared.ts";
// Git 端点（2026-12-02 随设计 07 加）：执行器随出口导出，组合根缺省用真件；集成测试换成起 node 的桩（规格 GA-15 到 GA-20）。
export { createGitBackend } from "./git-backend.ts";
export type { GitBackend, GitBackendOptions, GitBackendProcess } from "./git-backend.ts";
export type { GitEndpoint } from "./git-endpoint.ts";
export type { PushCommand } from "./pkt-line.ts";
