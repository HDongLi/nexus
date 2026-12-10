import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import {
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
import type { GitBackend } from "./git-backend.ts";
import type { GitRunner } from "./git.ts";
import type { ProjectRecord, ProjectRepo, VisibilityScope } from "./repo.ts";
import {
  discardRepository,
  eraseRepository,
  type EraseRepository,
  type ProjectHead,
} from "./repository.ts";
import type { DeleteBlocker } from "./codes.ts";

/**
 * 几个用例文件共用的东西：依赖的形状、结果的形状、上下文。
 * 形状也放在这里，是为了让 service.ts 和 create.ts、remove.ts、group-visibility.ts 都不必回头引用对方（模块依赖必须无环）。
 * 用例本身在 service.ts（清单、详情、改）、create.ts（新建）、remove.ts（删除）和 group-visibility.ts（一个组的可见工程）；
 * 业务规则只住在这四个文件里，依赖全部由创建函数显式传进来，模块不自己去拿。
 */

/**
 * 调用者：当前登录的账号，加上他所属的用户组编号（规格 G-32、G-34，2026-11-28）。
 * 组编号由访问闸在认证时放进请求上下文，处理函数组装到这里；模块不调身份模块（规格 G-31）。
 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/**
 * 可见性判定：从调用者交出范围（规格 P-10）。清单、详情、改三处都只问它。
 * 缺省实现见 callerScope；测试换成恒假（什么都匹配不上）、恒真（all）。
 */
export type Visibility = (caller: Caller) => VisibilityScope;

/** 缺省的可见性（Prod 与 all 通用可见性）：系统管理员全部；否则 project_members 三角色任一或所属用户组可见（2026-12-10 T-0115）。 */
export const callerScope: Visibility = (caller) =>
  caller.isAdmin
    ? { kind: "all" }
    : { kind: "filtered", creatorId: caller.id, groupIds: caller.groupIds };

/** 一体模式（all）下的研发编辑范围：严格排除 role = 'viewer'，兑现「生产权限不上开发面」（2026-12-10 T-0115，设计 2A §4.1）。 */
export const editCallerScope: Visibility = (caller) =>
  caller.isAdmin
    ? { kind: "all" }
    : {
        kind: "filtered",
        creatorId: caller.id,
        groupIds: caller.groupIds,
        roles: ["admin", "editor"],
      };

/** 纯粹开发面（NEXUS_FACE_MODE=dev）下的可见与编辑范围：仅认系统管理员与本工程 admin/editor，忽略 viewer 与 project_groups（设计 2A §4.1）。 */
export const devCallerScope: Visibility = (caller) =>
  caller.isAdmin
    ? { kind: "all" }
    : { kind: "filtered", creatorId: caller.id, groupIds: [], roles: ["admin", "editor"] };

export interface ProjectGroupSummary {
  id: string;
  name: string;
  memberCount: number;
}

/** 面向工程级 ACL 的身份只读查询口（由组合根注入 modules/identity 的 createIdentityAclQueries，2026-12-10 T-0115）。 */
export interface ProjectIdentityQueries {
  listGroupSummaries(): Promise<ProjectGroupSummary[]>;
  groupsExist(groupIds: readonly string[]): Promise<boolean>;
  usersExist(userIds: readonly string[]): Promise<boolean>;
}

/**
 * 「这个用户组在不在」（规格 G-31）。身份模块的唯一公开查询，由组合根接到这里；
 * 读和整体替换一个组的可见工程之前先问它，不在回 404。
 */
export type GroupExists = (groupId: string) => Promise<boolean>;

/**
 * 删除前要问的三句（规格 P-40，设计 08「模块边界」，2026-12-02）：会话与沙盒一句、发布一句、队列一句。
 * 形状由本模块定；组合根把会话、发布、队列模块的只读查询接进来，测试换桩。
 * 会话、发布、队列都已经依赖本模块的出口，本模块反过来 import 它们就成环——所以是「工程模块定形状，组合根接线」。
 * 三句都用各自的连接，不进本模块的事务；检查和事务之间那一点窗口，发布那边由库把关（设计 08「用例的次序」第 5 步）。
 */
export interface ProjectDeletionChecks {
  /** 没结束的会话（starting 或 running，哪一种会话都算）有几个、在役的沙盒（没合入没废弃）有几个。 */
  sessions(projectId: string): Promise<{ runningSessions: number; activeSandboxes: number }>;
  /** 启用中的绑定有几条、没结束的发布（status 是 running）有几次。 */
  bindings(projectId: string): Promise<{ enabledBindings: number; runningReleases: number }>;
  /** 没收场的队列任务（排队、在跑、等人）有几条（设计 08 待裁点 3，编排者 2026-12-02 采纳）。 */
  tasks(projectId: string): Promise<{ openTasks: number }>;
}

/** 三句查询回的五个数，翻成 reasons 之前的样子（remove.ts 的 blockersOf）。 */
export interface DeleteCounts {
  runningSessions: number;
  activeSandboxes: number;
  openTasks: number;
  enabledBindings: number;
  runningReleases: number;
}

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface ProjectsLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

/**
 * Git 端点的两个上限（规格 GA-19，2026-12-02）。配置项 GIT_MAX_BODY_MIB、GIT_TIMEOUT_SECONDS 由应用读进来；
 * 缺省 512 MiB 和 600 秒是初值，量过之后调的是配置的缺省值，不改这里的代码。
 */
export interface GitLimits {
  /** 单次 Git 请求的请求体上限，字节。 */
  maxBodyBytes: number;
  /** 单次 Git 请求的时长上限，毫秒：从起进程那一刻到响应发完。 */
  timeoutMs: number;
}

export const DEFAULT_GIT_LIMITS: GitLimits = {
  maxBodyBytes: 512 * 1024 * 1024,
  timeoutMs: 600 * 1000,
};

export interface ProjectsServiceDeps {
  db: Db;
  repo: ProjectRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 配置项 PROJECTS_ROOT，由应用读了环境变量传进来。启动时已经建好。 */
  root: string;
  /** git 执行器，带超时。测试换桩。 */
  git: GitRunner;
  canSee: Visibility;
  /** 研发编辑范围判定（canEdit / listEditable / Git 端点用，2026-12-10 T-0115）。缺省 editCallerScope（严格排除 viewer）。 */
  canEdit?: Visibility;
  /** 「用户组在不在」。身份模块的公开查询，组合根接线；测试换桩（规格 G-31）。 */
  groupExists: GroupExists;
  /** 身份模块只读组摘要与批量用户/组存在性核验口（2026-12-10 T-0115）；不给时回退到 groupExists 与空列表替身。 */
  aclQueries?: ProjectIdentityQueries;
  /** 删除前要问的三句（规格 P-40）。组合根接线；不给就是没法删——问不出来不能说「不挡」。 */
  deletionChecks: ProjectDeletionChecks;
  /** 删仓库目录那一步（规格 P-43）。缺省是真实现；测试换成记调用的桩、失败的桩。 */
  erase?: EraseRepository;
  /** 日志。底层原因连同请求号写在这里，不回给调用方（规格 P-05）。 */
  log?: ProjectsLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** Git 端点起进程的执行器。不给就是真的 `git http-backend`；测试换成起 node 的桩（设计 07「测试缝」）。 */
  backend?: GitBackend;
  /** Git 端点时长上限的那只定时器。不给就是真件。 */
  timers?: Timers;
  /** Git 端点的两个上限。不给就是缺省值。 */
  gitLimits?: GitLimits;
}

export interface CreateProjectInput {
  slug: string;
  displayName?: string | undefined;
  avatar?: string | undefined;
}

/** 至少带一个，由路由的形状保证。 */
export interface UpdateProjectInput {
  displayName?: string | undefined;
  avatar?: string | undefined;
}

export type CreateProjectResult =
  | { kind: "ok"; project: ProjectRecord }
  /** 短名已被占用，没建仓库；或者撞上了唯一约束，刚建的仓库已删（规格 P-15、P-21）。 */
  | { kind: "slug_taken" }
  /** 没建成，已回到什么都没发生过（规格 P-20）。 */
  | { kind: "failed" };

export type UpdateProjectResult =
  | { kind: "ok"; project: ProjectRecord }
  | { kind: "not_found" }
  | { kind: "forbidden" };

/** 删除的四种结局（规格 P-39、P-40）：删掉了、看不见或不存在、看得见但删不了、有挡着的（带全部原因）。 */
export type RemoveProjectResult =
  | { kind: "ok" }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "blocked"; reasons: DeleteBlocker[] };

/** 一条看得见的工程加它默认分支的最新提交（规格 P-25）。 */
export interface ProjectDetail {
  project: ProjectRecord;
  head: ProjectHead;
}

export interface ProjectsContext {
  deps: ProjectsServiceDeps;
  editScope: Visibility;
  aclQueries: ProjectIdentityQueries;
  now(): Date;
  /** 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 P-24、P-33）。 */
  /** 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 P-24、P-33）；推送事件没有写入，不开事务（规格 GA-21）。 */
  emit(
    tx: Tx | undefined,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /** 建仓或写记录失败：底层原因连同请求号写进日志（规格 P-05）。 */
  report(step: string, projectId: string, traceId: string | undefined, err: unknown): void;
  /** 记录落不下时扔掉刚建的仓库；删不掉要留痕（规格 P-06）。 */
  discard(projectId: string, traceId: string | undefined): Promise<void>;
  /**
   * 记录删掉之后删仓库目录（规格 P-43）：先改名再删；目录本来就不在不算错；别的失败只记一条错误日志
   * （工程编号、请求号、败在改名还是删除、底层原因），不重试、不回滚、不再抛。
   */
  erase(projectId: string, traceId: string | undefined): Promise<void>;
}

/**
 * 发事件之前先过形状（沿用身份模块的做法）：payload 里多一个键、`changes` 一个改动都没有，都当场抛，
 * 不让夹带服务器路径的事件写进库（规格 P-35）。认不出的类型不拦：别处往后加了事件、忘了登记形状，不该把业务拦下。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = {
  [PROJECT_CREATED]: projectCreatedPayload,
  [PROJECT_UPDATED]: projectUpdatedPayload,
  [PROJECT_DELETED]: projectDeletedPayload,
  [VISIBILITY_CHANGED]: visibilityChangedPayload,
  [GIT_PUSHED]: gitPushedPayload,
  [PROJECT_ADMINS_CHANGED]: projectAdminsChangedPayload,
  [PROJECT_COLLABORATORS_CHANGED]: projectCollaboratorsChangedPayload,
  [PROJECT_ACCESS_CHANGED]: projectAccessChangedPayload,
};

export function createProjectsContext(deps: ProjectsServiceDeps): ProjectsContext {
  const now = deps.now ?? ((): Date => new Date());
  const editScope = deps.canEdit ?? editCallerScope;
  const aclQueries: ProjectIdentityQueries = deps.aclQueries ?? {
    listGroupSummaries: async () => [],
    groupsExist: async (ids) => {
      const checks = await Promise.all([...new Set(ids)].map((id) => deps.groupExists(id)));
      return checks.every(Boolean);
    },
    usersExist: async () => true,
  };
  return {
    deps,
    editScope,
    aclQueries,
    now,
    // 写成 async：形状不对时拒绝，而不是同步抛。调用方一律 await，两种写法到了那里都一样。
    async emit(tx, type, subject, payload, traceId) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(
          `事件 ${type} 的 payload 不合形状：${JSON.stringify(Object.keys(payload as object))}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "projects",
          subject,
          payload,
          occurredAt: now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    report(step, projectId, traceId, err) {
      deps.log?.error({ requestId: traceId, projectId, step, err }, "工程没建成");
    },
    async discard(projectId, traceId) {
      if (!(await discardRepository(deps.root, projectId))) {
        deps.log?.warn({ requestId: traceId, projectId }, "记录没落下，裸仓库却删不掉");
      }
    },
    async erase(projectId, traceId) {
      // 时间戳取自注入的时钟（设计 08「用例的次序」第 6 步）。
      const result = await (deps.erase ?? eraseRepository).run({
        root: deps.root,
        id: projectId,
        timestamp: now().getTime(),
      });
      if (result.ok) return;
      // 只记一条：记录已经没了，留下的目录不占短名（P-19）；不再抛，接口照旧回 200。
      deps.log?.error(
        { requestId: traceId, projectId, step: result.step, err: result.err },
        "工程删掉了，仓库目录删不掉",
      );
    },
  };
}

// 「违反唯一约束」的判定住在 @nexus/db（isUniqueViolation，沿 cause 链找 23505）：这是数据库层的
// 知识，不是工程的；身份模块同款共用（2026-11-28 挪到公共包）。这里转出口，调用处不用改。
export { isUniqueViolation } from "@nexus/db";
