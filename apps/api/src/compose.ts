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
  type EraseRepository,
  type GitRunner,
  type GroupExists,
  type ProjectDeletionChecks,
  type ProjectRepo,
  type ProjectsModule,
  type Visibility,
} from "@nexus/projects";
import {
  createQueueModule,
  queueContract,
  type QueueModule,
  type QueueRepo,
  type QueueSessions,
  type QueueTuning,
} from "@nexus/queue";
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
  type SessionsDeps,
  type WorkspaceExtractor,
} from "@nexus/sessions";
import { createRealTimers, type Timers } from "@nexus/timers";
import {
  createFakeExecutor,
  createServersModule,
  createSshExecutor,
  serversContract,
  type Executor,
  type GroupExists as ServersGroupExists,
  type ServersModule,
  type ServersRepo,
  type TuningOverride,
  type Visibility as ServersVisibility,
} from "@nexus/servers";
import { join } from "node:path";
import {
  createSystemModule,
  createSystemRepo,
  systemContract,
  type SystemModule,
} from "@nexus/system";
import { randomUUID } from "node:crypto";
import { deployContract, type DeployModule } from "@nexus/deploy";
import type { Logger } from "pino";
import { createApp } from "./app.ts";
import { wireDeploy, type DeployOptions as DeployWiringOptions } from "./deploy-module.ts";
import { clientIp } from "./http/client-ip.ts";
import { sshKnownHostsFile } from "./deploy-key.ts";
import { createIdentityVerifier } from "./http/identity-verifier.ts";

/** 工程模块的可替换件。不给就是真的；集成测试换进来（规格 P-10、P-20、P-22、P-43、G-31）。 */
export interface ProjectsOptions {
  /** 可见性判定：比如换成恒假、恒真（范围形状见 @nexus/projects 的 VisibilityScope）。 */
  canSee?: Visibility;
  /** 「用户组在不在」的查询：换成恒假、恒真的桩验两条组路由的反应（规格 G-31）。 */
  groupExists?: GroupExists;
  /** git 执行器：比如换成会失败、会挂起的桩。 */
  git?: GitRunner;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚、刚建的仓库被扔掉（规格 P-20）。 */
  repo?: ProjectRepo;
  /** 删除前要问的三句：换成恒回「没有」的桩、会抛错的桩（规格 P-40、P-42）。 */
  deletionChecks?: ProjectDeletionChecks;
  /** 删仓库目录那一步：换成记调用的桩、失败的桩（规格 P-43）。 */
  erase?: EraseRepository;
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
  /**
   * 合入成功那一刻的回调（2026-11-30 第 6 片第二波，设计 06b「自动发布」）：组合根把发布模块的 onMerged 接进来；
   * 集成测试换成记数的桩。不给就是不接：探测的每一轮顺带看待发布，慢路照走。
   */
  onMerged?: SessionsDeps["onMerged"];
}

/** 队列模块的可替换件（规格 Q-45、Q-55 的验收缝）。不给就是真的；集成测试换桩。 */
export interface QueueOptions {
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 Q-55）。 */
  repo?: QueueRepo;
  /** 定时器：测试换成拨表就着的假队列，一拍不真等（规格 Q-45）。 */
  timers?: Timers;
  /** 时长与上限的替换：就绪窗、空闲时限、拍内等就绪这些时限类的要求才拨（设计 05「验证」）。 */
  tuning?: Partial<QueueTuning>;
  /**
   * 给队列用的那几样会话用例再包一层：收到真的那份，回要用的那份。集成测试让某一条任务的读取抛错，
   * 验一拍里一条任务的异常不拖死别的（规格 Q-49 的「仓储读取抛错」）。不给就是不包。
   */
  wrapSessions?: (real: QueueSessions) => QueueSessions;
}

/** 服务器模块的可替换件（规格 RL-08、RL-09、RL-20、RL-21、RL-62 的验收缝）。不给就是真的；集成测试换桩。 */
export interface ServersOptions {
  /** 执行器：换成仓里的假执行器、会抛错的桩（规格 RL-20、RL-21）。 */
  executor?: Executor;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 RL-62）。 */
  repo?: ServersRepo;
  /** 定时器：测试换成拨表就着的假队列，验活一轮不真等 180 秒（规格 RL-21）。 */
  timers?: Timers;
  /** 可见性判定：换成恒假、恒真的桩（规格 RL-08、RL-15 的验收）。 */
  canSee?: ServersVisibility;
  /** 「用户组在不在」的查询：换成恒假、恒真的桩（规格 RL-09、RL-16 的验收）。 */
  groupExists?: ServersGroupExists;
  /** 时长与上限的替换（就绪窗那一类的要求才拨，设计 06a「配置」）。 */
  tuning?: TuningOverride;
}

/** 发布模块的可替换件（规格 RL-27、RL-62 的验收缝）：形状和接线都在 deploy-module.ts。 */
export type DeployOptions = DeployWiringOptions;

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
  /** 队列模块的可替换件。不给就是真的。 */
  queue?: QueueOptions;
  /** 配置项 DEPLOY_KEY_FILE：部署钥匙文件的位置。不给就是平台没有部署钥匙（规格 RL-14）。 */
  deployKeyFile?: string | undefined;
  /** 配置项 SERVERS_EXECUTOR：缺省 ssh（真实实现）；fake 是仓里的假执行器，只给端到端和手工走查用。 */
  serversExecutor?: "ssh" | "fake";
  /** 服务器模块的可替换件。不给就是真的。 */
  servers?: ServersOptions;
  /** 发布模块的可替换件。不给就是真的。 */
  deploy?: DeployOptions;
}

export interface Composed {
  app: ReturnType<typeof createApp>["app"];
  eventLog: EventLog;
  system: SystemModule;
  identity: IdentityModule;
  projects: ProjectsModule;
  sessions: SessionsModule;
  queue: QueueModule;
  servers: ServersModule;
  deploy: DeployModule;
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
  // 删除前要问的三句（设计 08「模块边界」，2026-12-02 T-0078）：工程模块定形状，这里接会话、发布、队列的只读查询。
  // 那三个模块都在工程模块之后才建，所以写成闭包（删除发生在启动之后，那时都在）；发布模块先留一个位，同下面 onMerged 的接法。
  let deploy: DeployModule | undefined;
  const projects = createProjectsModule({
    db: input.db,
    repo: input.projects?.repo ?? createProjectsRepo(),
    eventLog,
    root: input.projectsRoot,
    git: input.projects?.git ?? createGitRunner(),
    canSee: input.projects?.canSee ?? callerScope,
    groupExists: input.projects?.groupExists ?? identity.service.groupExists,
    deletionChecks: input.projects?.deletionChecks ?? {
      sessions: (projectId) => sessions.service.projectDeletionCheck(projectId),
      // 问不出来不能说「不挡」：发布模块没装好时宁可这一句抛错（500），也不回「没有」。
      bindings: (projectId) => {
        if (deploy === undefined) throw new Error("发布模块还没装好，问不出有没有在途的发布");
        return deploy.service.projectDeletionCheck(projectId);
      },
      tasks: (projectId) => queue.service.projectDeletionCheck(projectId),
    },
    ...(input.projects?.erase === undefined ? {} : { erase: input.projects.erase }),
    // 建仓失败时模块要把底层原因连同请求号写进日志（规格 P-05）。
    log: input.log,
    ...clock,
  });

  // 会话模块与工程模块是 ADR 0006 的第一种关系（sessions → projects 单向）：
  // 运行时只调三个只读出口——canSee / slugOf / projectRepoPath（设计 04「模块边界」，T-0028 接线）。
  // 合入成功那一刻的回调接到发布模块（设计 06b「自动发布」的快路）：两个模块互不 import，接线只在这里。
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
    // 回调是「叫醒」：发布模块重算待发布、查自动发布，不等待。测试换成记数的桩；给了 deploy 就一定要接到它。
    onMerged:
      input.sessions?.onMerged ??
      ((merged) => void deploy?.service.onMerged(merged.projectId, merged.commit)),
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

  // 队列模块与会话模块是 ADR 0006 的第一种关系（queue → sessions 单向，设计 05「模块边界」）：
  // 运行时只调会话出口上的用例和两条只读查询，全以「平台自己」这个没有账号的调用方走（规格 Q-51）。
  // 对工程模块只问 canSee（规格 Q-05、Q-52）；检查件和会话模块是同一件（规格 Q-09）。
  // 2026-11-29 T-0035 接线。
  const queue = createQueueModule({
    db: input.db,
    eventLog,
    canSeeProject: (caller, projectId) => projects.service.canSee(caller, projectId),
    sessions:
      input.queue?.wrapSessions === undefined
        ? sessions.service
        : input.queue.wrapSessions(sessions.service),
    inspect: input.sessions?.inspect ?? ruleInspection,
    timers: input.queue?.timers ?? createRealTimers(),
    ...(input.queue?.repo === undefined ? {} : { repo: input.queue.repo }),
    ...(input.queue?.tuning === undefined ? {} : { tuning: input.queue.tuning }),
    log: input.log,
    ...clock,
  });

  // 启动对账在迁移之后、听端口之前（设计 04「文件怎么分」）：把 starting/running 的会话收场、
  // 沙盒残枝对一遍账（worktree prune、空目录、.merge 残留），附件自净一遍，然后起后台定时器。
  await sessions.service.reconcileAtBoot();
  await sessions.service.runAttachmentCleanup();
  // 真正常驻的定时器只有这一个（A-43）：unref、关停时清、不碰请求路径（设计 04「进程」）。
  sessions.service.startAttachmentCleanupTimer();

  // 队列对账排在会话对账之后（设计 05「派发器」的平台启动）：会话那半边先把手里的进程状态收干净，
  // 队列再把库里在跑的任务逐条置等人（规格 Q-48），然后立刻叫醒一拍——不等它跑完：
  // 一拍在后台走，听端口不被一个工程的派发拖住（派发里有一段拍内等就绪）。
  await queue.service.reconcileAtBoot();
  queue.service.wake();

  // 服务器模块对别的模块只问身份模块一件事：这个用户组在不在（设计 06a 的形状图）。
  // 执行器从出口取（同 createGitRunner 的先例）：缺省是真实实现，起系统的 ssh，钥匙只认位置；
  // 端到端和手工走查经配置 SERVERS_EXECUTOR=fake 换成仓里的假执行器（裁决第 4 题）。
  // 2026-11-30 T-0049 接线。
  const servers = createServersModule({
    db: input.db,
    eventLog,
    groupExists: input.servers?.groupExists ?? identity.service.groupExists,
    executor:
      input.servers?.executor ??
      (input.serversExecutor === "fake"
        ? createFakeExecutor(clock).executor
        : createSshExecutor({
            keyFile: input.deployKeyFile,
            knownHostsFile: sshKnownHostsFile(input.dataDir),
          })),
    timers: input.servers?.timers ?? createRealTimers(),
    ...(input.servers?.canSee === undefined ? {} : { canSee: input.servers.canSee }),
    ...(input.servers?.repo === undefined ? {} : { repo: input.servers.repo }),
    ...(input.servers?.tuning === undefined ? {} : { tuning: input.servers.tuning }),
    log: input.log,
    ...clock,
  });
  // 启动的最后一步（设计 06a 的形状图）：看一眼有没有配了档案的服务器，有就约第一轮——
  // 排在会话、队列的对账之后，听端口之前；约的是 180 秒之后的事，不拖启动。
  await servers.service.startKeepalive();

  // 发布模块（2026-11-30 T-0052 接线，设计 06b「文件怎么分」）：接线和可替换件在 deploy-module.ts。
  // 启动对账在服务器模块启动之后、听端口之前（设计 06b「启动对账」）：对每条在途的发布问一次服务器「当前」指向哪；
  // 然后看一眼有没有启用的绑定，有就约第一轮探测——约的是 60 秒之后的事，不拖启动。
  const built = wireDeploy(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      serversExecutor: input.serversExecutor,
      git: input.projects?.git ?? createGitRunner(),
      ...clock,
      ...(input.deploy === undefined ? {} : { deploy: input.deploy }),
    },
    { servers, projects, eventLog },
  );
  deploy = built;
  await built.service.reconcileAtBoot();
  await built.service.start();

  const { app } = createApp({
    log: input.log,
    modules: [
      { name: systemContract.name, bindings: system.bindings },
      { name: identityContract.name, bindings: identity.bindings },
      { name: projectsContract.name, bindings: projects.bindings },
      { name: sessionsContract.name, bindings: sessions.bindings },
      { name: queueContract.name, bindings: queue.bindings },
      { name: serversContract.name, bindings: servers.bindings },
      { name: deployContract.name, bindings: built.bindings },
    ],
    verify: createIdentityVerifier(identity),
    publicOrigin: input.publicOrigin,
  });

  return {
    app,
    eventLog,
    system,
    identity,
    projects,
    sessions,
    queue,
    servers,
    deploy: built,
    bootId,
  };
}
