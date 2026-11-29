import type { Db } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import {
  createIdentityModule,
  createIdentityRepo,
  identityContract,
  type IdentityModule,
  type IdentityRepo,
} from "@nexus/identity";
import {
  callerScope,
  createGitRunner,
  createProjectsModule,
  createProjectsRepo,
  projectRepoPath,
  projectsContract,
  type GitRunner,
  type GroupExists,
  type ProjectRepo,
  type ProjectsModule,
  type Visibility,
} from "@nexus/projects";
import {
  createSessionsModule,
  sessionsContract,
  ruleInspection,
  createSpawnLauncher,
  createArchiveExtractor,
  type Inspection,
  type SessionsModule,
  type SessionsRepo,
  type AssistantConfig,
  type ProcessLauncher,
  type Timers,
  type WorkspaceExtractor,
} from "@nexus/sessions";
import { join } from "node:path";
import {
  createSystemModule,
  createSystemRepo,
  systemContract,
  type SystemModule,
} from "@nexus/system";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { createApp } from "./app.ts";
import { clientIp } from "./http/client-ip.ts";
import { createIdentityVerifier } from "./http/identity-verifier.ts";

/** 工程模块的可替换件。不给就是真的；集成测试换进来（规格 P-10、P-20、P-22、G-31）。 */
export interface ProjectsOptions {
  /** 可见性判定：比如换成恒假、恒真（范围形状见 @nexus/projects 的 VisibilityScope）。 */
  canSee?: Visibility;
  /** 「用户组在不在」的查询：换成恒假、恒真的桩验两条组路由的反应（规格 G-31）。 */
  groupExists?: GroupExists;
  /** git 执行器：比如换成会失败、会挂起的桩。 */
  git?: GitRunner;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚、刚建的仓库被扔掉（规格 P-20）。 */
  repo?: ProjectRepo;
}

/** 会话模块的可替换件（规格 A-27、A-30 的验收缝）。不给就是真的；集成测试换桩。 */
export interface SessionsOptions {
  /** 检查件：换成恒拦、恒放行的桩验 422 与原文（规格 A-30、A-31）。 */
  inspect?: Inspection;
  /** 代理进程怎么拉起：换成挂起不就绪、当场抛错的桩（规格 A-14、A-28）。 */
  launcher?: ProcessLauncher;
  /** 说会话的检出怎么抽：测试换成把几个文件抄进目录的桩（规格 A-15）。 */
  extractWorkspace?: WorkspaceExtractor;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 A-69）。 */
  repo?: SessionsRepo;
  /** 定时器：测试换成拨表就着的假队列，启动超时和没响应提醒不真等（规格 A-14、A-22）。 */
  timers?: Timers;
}

export interface ComposeInput {
  db: Db;
  log: Logger;
  version: string;
  runtime: string;
  /** 对外地址（配置项 PUBLIC_ORIGIN），启动时校验过。没配就按请求自己的地址比对来源。 */
  publicOrigin?: string | undefined;
  passwordMinLength: number;
  /** 配置项 PROJECTS_ROOT。启动时已经建好；集成测试指到临时目录。 */
  projectsRoot: string;
  /** 配置项 DATA_DIR：附件文件落在它下面的 attachments/（规格 A-39）。 */
  dataDir: string;
  /** 助手清单（配置项 ASSISTANTS，规格 A-07）。缺省空：一个助手都没有时启动一律 409。 */
  assistants?: readonly AssistantConfig[];
  /** 配置项 CHAT_QUOTA（规格 A-24）。缺省 3。 */
  chatQuota?: number;
  /** 配置项 SANDBOX_QUOTA（规格 A-45）。缺省 2。 */
  sandboxQuota?: number;
  /** 回执要往哪打（NEXUS_SESSION_CREDENTIAL 之外的第三样平台环境，设计 04「进程」）。 */
  apiBase?: string;
  /** 当前时间。测试拨表用，不给就是系统时钟。 */
  now?: () => Date;
  /** 身份模块的仓储。不给就是真的；集成测试换一份进来，比如写入之后故意抛错，验事件跟着回滚（规格 I-41）。 */
  repo?: IdentityRepo;
  /** 工程模块的可替换件。不给就是真的。 */
  projects?: ProjectsOptions;
  /** 会话模块的可替换件。不给就是真的。 */
  sessions?: SessionsOptions;
}

export interface Composed {
  app: ReturnType<typeof createApp>["app"];
  eventLog: EventLog;
  system: SystemModule;
  identity: IdentityModule;
  projects: ProjectsModule;
  sessions: SessionsModule;
  /** 这一轮启动的编号，把这一轮的日志和事件串起来。 */
  bootId: string;
}

/**
 * 把各模块装进应用。进程启动、集成测试都走这一个函数，走的是同一份接线：
 * 手工拼一份「差不多的」应用来测，测通过的就不是真正上线的那一份（2026-11-27，身份模块接入时抽出）。
 * 这里只有装配，没有业务（主张 P4）。
 */
export async function composeApp(input: ComposeInput): Promise<Composed> {
  const clock = input.now === undefined ? {} : { now: input.now };
  const eventLog = createEventLog({ db: input.db });

  const system = createSystemModule({
    repo: createSystemRepo(input.db),
    eventLog,
    version: input.version,
    runtime: input.runtime,
    ...clock,
  });
  const bootId = randomUUID();
  await system.service.recordStart(bootId);

  const identity = createIdentityModule({
    db: input.db,
    repo: input.repo ?? createIdentityRepo(),
    eventLog,
    passwordMinLength: input.passwordMinLength,
    clientIp,
    ...clock,
  });

  // 可见性是「管理员全部；否则创建者或组员」（规格 G-32）；「组在不在」接身份模块的公开查询（规格 G-31）。
  // 认证结果里的组编号经访问闸进请求上下文，工程的路由处理函数组装给模块（规格 G-34）。
  const projects = createProjectsModule({
    db: input.db,
    repo: input.projects?.repo ?? createProjectsRepo(),
    eventLog,
    root: input.projectsRoot,
    git: input.projects?.git ?? createGitRunner(),
    canSee: input.projects?.canSee ?? callerScope,
    groupExists: input.projects?.groupExists ?? identity.service.groupExists,
    // 建仓失败时模块要把底层原因连同请求号写进日志（规格 P-05）。
    log: input.log,
    ...clock,
  });

  // 会话模块与工程模块是 ADR 0006 的第一种关系（sessions → projects 单向）：
  // 运行时只调三个只读出口——canSee / slugOf / projectRepoPath（设计 04「模块边界」，T-0028 接线）。
  const sessions = createSessionsModule({
    db: input.db,
    eventLog,
    projectsRoot: input.projectsRoot,
    dataDir: input.dataDir,
    git: input.projects?.git ?? createGitRunner(),
    canSeeProject: (caller, projectId) => projects.service.canSee(caller, projectId),
    listVisibleProjects: (caller) =>
      projects.service.list(caller).then((rows) => rows.map((row) => row.id)),
    slugOf: (projectId) => projects.service.slugOf(projectId),
    projectRepoPath: (projectId) => projectRepoPath(input.projectsRoot, projectId),
    ...(input.assistants === undefined ? {} : { assistants: input.assistants }),
    ...(input.chatQuota === undefined ? {} : { chatQuota: input.chatQuota }),
    ...(input.sandboxQuota === undefined ? {} : { sandboxQuota: input.sandboxQuota }),
    ...(input.apiBase === undefined ? {} : { apiBase: input.apiBase }),
    ...(input.sessions?.repo === undefined ? {} : { repo: input.sessions.repo }),
    ...(input.sessions?.timers === undefined ? {} : { timers: input.sessions.timers }),
    inspect: input.sessions?.inspect ?? ruleInspection,
    launcher: input.sessions?.launcher ?? createSpawnLauncher(),
    extractWorkspace:
      input.sessions?.extractWorkspace ??
      createArchiveExtractor({
        git: input.projects?.git ?? createGitRunner(),
        scratchDir: join(input.projectsRoot, ".tmp"),
      }),
    log: input.log,
    ...clock,
  });

  // 启动对账在迁移之后、听端口之前（设计 04「文件怎么分」）：把 starting/running 的会话收场、
  // 沙盒残枝对一遍账（worktree prune、空目录、.merge 残留），附件自净一遍，然后起后台定时器。
  await sessions.service.reconcileAtBoot();
  await sessions.service.runAttachmentCleanup();
  // 真正常驻的定时器只有这一个（A-43）：unref、关停时清、不碰请求路径（设计 04「进程」）。
  sessions.service.startAttachmentCleanupTimer();

  const { app } = createApp({
    log: input.log,
    modules: [
      { name: systemContract.name, bindings: system.bindings },
      { name: identityContract.name, bindings: identity.bindings },
      { name: projectsContract.name, bindings: projects.bindings },
      { name: sessionsContract.name, bindings: sessions.bindings },
    ],
    verify: createIdentityVerifier(identity),
    publicOrigin: input.publicOrigin,
  });

  return { app, eventLog, system, identity, projects, sessions, bootId };
}
