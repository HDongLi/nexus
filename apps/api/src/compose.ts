import { createEventLog } from "@nexus/event-log";
import type { DataMapModule } from "@nexus/data-map";
import type { FeedbackModule } from "@nexus/feedback";
import { createIdentityModule, createIdentityRepo } from "@nexus/identity";
import {
  callerScope,
  createGitRunner,
  createProjectsModule,
  createProjectsRepo,
  type ProjectsModule,
} from "@nexus/projects";
import { createQueueModule } from "@nexus/queue";
import { createRealTimers } from "@nexus/timers";
import { createFakeExecutor, createServersModule, createSshExecutor } from "@nexus/servers";
import { createSystemModule, createSystemRepo } from "@nexus/system";
import { randomUUID } from "node:crypto";
import type { DataJobsModule } from "@nexus/data-jobs";
import type { DeployModule } from "@nexus/deploy";
import { wireAiGateway } from "./ai-gateway-module.ts";
import { wireAppTasks } from "./app-tasks-module.ts";
import { resolveBackupExecutor, wireBackup } from "./backup-module.ts";
import { wireBatchDispatch } from "./batch-dispatch-module.ts";
import { mountComposedApp } from "./compose-bindings.ts";
import { wireDataMap } from "./data-map-module.ts";
import { wireDeploy } from "./deploy-module.ts";
import { wireDrExtension } from "./dr-extension-module.ts";
import { onTaskSettledFor, wireFeedback } from "./feedback-module.ts";
import { wirePortal } from "./portal-module.ts";
import { wireProjectDocs } from "./project-docs-module.ts";
import { wireDataJobs } from "./data-jobs-module.ts";
import { wireSessions } from "./sessions-module.ts";
import { gitDeps } from "./git-module.ts";
import { clientIp } from "./http/client-ip.ts";
import { sshKnownHostsFile } from "./deploy-key.ts";
import { wireInspection } from "./inspection-module.ts";
import type { Composed, ComposeInput } from "./compose-types.ts";

// 可替换件、入参、产出三样 2026-12-03（T-0091 并入主干时）挪去 compose-types.ts：工程文档模块接进来之后这个文件过了 400 行（铁律 8）。
// 这里原样转出，引用方（main.ts、testing/ 下的夹具、各集成测试）不用改。
export type {
  AiGatewayOptions,
  AppTasksOptions,
  BackupOptions,
  BatchDispatchOptions,
  Composed,
  ComposeInput,
  DataJobsOptions,
  DataMapOptions,
  DeployOptions,
  DrExtensionOptions,
  InspectionOptions,
  PortalOptions,
  ProjectDocsOptions,
  ProjectsOptions,
  QueueOptions,
  ServersOptions,
  SessionsOptions,
} from "./compose-types.ts";

/**
 * 把各模块装进应用。进程启动、集成测试都走这一个函数，走的是同一份接线：
 * 手工拼一份「差不多的」应用来测，测通过的就不是真正上线的那一份（2026-11-27，身份模块接入时抽出）。
 * 这里只有装配，没有业务（主张 P4）。
 */
export async function composeApp(input: ComposeInput): Promise<Composed> {
  const clock = input.now === undefined ? {} : { now: input.now };
  const faceMode = input.faceMode ?? "all";
  const isProdFace = faceMode === "prod";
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

  // auth_request 按工程短名判定可见性：直接组合工程模块既有的 bySlug + canSee，不改 modules/projects（设计 P1）。
  let projectsRef: ProjectsModule | undefined;
  const identity = createIdentityModule({
    db: input.db,
    repo: input.repo ?? createIdentityRepo(),
    eventLog,
    passwordMinLength: input.passwordMinLength,
    clientIp,
    faceMode,
    log: input.log,
    ...(input.oidc === undefined ? {} : { oidc: input.oidc }),
    ...(input.oidcProviderName === undefined ? {} : { oidcProviderName: input.oidcProviderName }),
    ...(input.oidcClient === undefined ? {} : { oidcClient: input.oidcClient }),
    ...(input.oidcMaxStates === undefined ? {} : { oidcMaxStates: input.oidcMaxStates }),
    resolveAppAccess: async (caller, slug) => {
      if (projectsRef === undefined) throw new Error("工程模块还没装好，无法判定应用访问权限");
      const found = await projectsRef.service.bySlug(slug);
      if (found === undefined) return false;
      return projectsRef.service.canSee(caller, found.id);
    },
    ...clock,
  });

  // 可见性是「管理员全部；否则创建者或组员」（规格 G-32）；「组在不在」接身份模块的公开查询（规格 G-31）。
  // 认证结果里的组编号经访问闸进请求上下文，工程的路由处理函数组装给模块（规格 G-34）。
  // 删除前要问的三句（设计 08「模块边界」，2026-12-02 T-0078）：工程模块定形状，这里接会话、发布、队列的只读查询。
  // 那三个模块都在工程模块之后才建，所以写成闭包（删除发生在启动之后，那时都在）；发布模块先留一个位，同下面 onMerged 的接法。
  let deploy: DeployModule | undefined;
  // 数据工单模块排在发布模块之后建（要用它的出口）；发布模块预检要问它的一句只读查询是稍后才装好的闭包（同 onMerged 的接法）。
  let dataJobs: DataJobsModule | undefined;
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
    // Git 端点（克隆与推送）的三样依赖：执行器、定时器、两个上限（设计 07「文件怎么分」）。
    ...gitDeps(input.projects?.gitEndpoint, input.gitLimits),
  });
  projectsRef = projects;

  // 安检模块（2026-12-03 T-0095，设计 12「组合根怎么接」）先于会话模块建：会话模块要拿它的检查件，它的事后问要调
  // 会话模块的用例（给会话追加系统条目）——后者是稍后才装好的闭包（同 onMerged 的接法）。
  const inspection = wireInspection(
    {
      db: input.db,
      log: input.log,
      ...clock,
      credential: input.inspectionModelCredential,
      ...(input.inspection === undefined ? {} : { inspection: input.inspection }),
    },
    {
      eventLog,
      sessions: {
        appendSystemEntry: (actor, sessionId, text) =>
          sessions.service.appendSystemEntry(actor, sessionId, text),
      },
    },
  );

  // 会话模块的接线在 sessions-module.ts（2026-12-02 T-0067 搬出：这个文件超了 400 行）。
  // 合入成功那一刻的回调接到发布模块（设计 06b「自动发布」的快路）：两个模块互不 import，接线只在这里——
  // 发布模块在下面才建，所以是一个稍后才装好的闭包（同上面删除前那三句里对 deploy 的接法）。
  // 安检的两样（检查件、落轨迹之后的那一声）同样只在这里接线：会话模块不 import 安检（规格 IN-08）。
  const sessions = wireSessions(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      git: input.projects?.git ?? createGitRunner(),
      ...clock,
      seedAssistants: input.seedAssistants,
      chatQuota: input.chatQuota,
      sandboxQuota: input.sandboxQuota,
      apiBase: input.apiBase,
      sessions: input.sessions,
    },
    {
      projects,
      eventLog,
      // 回调是「叫醒」：发布模块重算待发布、查自动发布，不等待。测试换了桩就不走这一条。
      onMerged: (merged) => void deploy?.service.onMerged(merged.projectId, merged.commit),
      inspection: {
        inspect: inspection.inspect,
        onMessageInspected: (message) => inspection.service.review(message),
      },
    },
  );

  // 队列模块与会话模块是 ADR 0006 的第一种关系（queue → sessions 单向，设计 05「模块边界」）：
  // 运行时只调会话出口上的用例和两条只读查询，全以「平台自己」这个没有账号的调用方走（规格 Q-51）。
  // 对工程模块只问 canSee（规格 Q-05、Q-52）；检查件和会话模块是同一件（规格 Q-09）——都是安检模块那一件（2026-12-03 T-0095）。
  // 2026-11-29 T-0035 接线。意见模块在队列之后才建：收场的回调经闭包取它（同 deploy 给 onMerged 的接法，T-0093）。
  let feedback: FeedbackModule | undefined;
  const queue = createQueueModule({
    db: input.db,
    eventLog,
    canSeeProject: (caller, projectId) => projects.service.canSee(caller, projectId),
    sessions:
      input.queue?.wrapSessions === undefined
        ? sessions.service
        : input.queue.wrapSessions(sessions.service),
    inspect: input.sessions?.inspect ?? inspection.inspect,
    timers: input.queue?.timers ?? createRealTimers(),
    ...(input.queue?.repo === undefined ? {} : { repo: input.queue.repo }),
    ...(input.queue?.tuning === undefined ? {} : { tuning: input.queue.tuning }),
    // 任务收场的事务提交之后叫一声意见模块（设计 11「模块边界」）：队列等它落定；null 是不接（测试缝）。
    ...(input.queue?.onSettled === null
      ? {}
      : { onSettled: input.queue?.onSettled ?? onTaskSettledFor(() => feedback) }),
    log: input.log,
    ...clock,
  });
  // 意见（T-0093）、托管应用任务投递（P4）与多工程批量派单（D3）：prod 模式传 undefined 停用开发面队列（PA-24）。
  const devQueueParts = { queue: isProdFace ? undefined : queue, projects, eventLog };
  feedback = wireFeedback(input, devQueueParts);
  const appTasks = wireAppTasks(input, devQueueParts);
  const batchDispatch = wireBatchDispatch(input, devQueueParts);

  // 开发面后台对账与常驻循环只在非 prod 模式下启动（规格 PA-24、设计 P1）。
  if (!isProdFace) {
    await inspection.service.start();
    await sessions.service.seedAssistantsAtBoot();
    await sessions.service.reconcileAtBoot();
    await sessions.service.runAttachmentCleanup();
    sessions.service.startAttachmentCleanupTimer();
    await queue.service.reconcileAtBoot();
    await feedback.service.reconcileAtBoot();
    queue.service.wake();
  }

  // AI 网关模块（设计 P5，2026-12-06）：属于生产面模块，零依赖其他业务模块；
  // 在 all 与 prod 模式均启动：补配置单行、装快照、非阻塞唤醒首轮巡检、预约留存清扫。
  const aiGateway = wireAiGateway(
    {
      db: input.db,
      log: input.log,
      ...clock,
      limits: input.aiGatewayLimits,
      aiGateway: input.aiGateway,
    },
    { eventLog },
  );
  await aiGateway.service.start();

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
  // 服务器验活循环仅在非 prod 模式启动；对象实例仍保留给数据工单/数据地图只读消费（PA-24）。
  if (!isProdFace) await servers.service.startKeepalive();

  // 发布模块（2026-11-30 T-0052 接线，设计 06b「文件怎么分」）：接线和可替换件在 deploy-module.ts。
  // 启动对账在服务器模块启动之后、听端口之前（设计 06b「启动对账」）：对每条在途的发布问一次服务器「当前」指向哪；
  // 然后看一眼有没有启用的绑定，有就约第一轮探测——约的是 60 秒之后的事，不拖启动。
  // 发成那一刻的回调（2026-12-04 T-0097，设计 13 裁决 3）接到数据地图的「发成即量」：数据地图在发布模块之后才建，
  // 所以是一个稍后才装好的闭包（同 onMerged 的接法）；测试换了桩就走桩，null 是不接。
  let dataMap: DataMapModule | undefined;
  const built = wireDeploy(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      serversExecutor: input.serversExecutor,
      git: input.projects?.git ?? createGitRunner(),
      ...clock,
      deploy: {
        ...input.deploy,
        onReleaseSucceeded:
          input.deploy?.onReleaseSucceeded === null
            ? undefined
            : (input.deploy?.onReleaseSucceeded ??
              ((released) => void dataMap?.service.onReleaseSucceeded(released))),
      },
    },
    { servers, projects, eventLog, dataJobsOf: () => dataJobs },
  );
  deploy = built;
  if (!isProdFace) {
    await built.service.reconcileAtBoot();
    await built.service.start();
  }

  // 备份编排（2026-12-06 W2-P3-BE，设计 P3）：排在发布之后、数据地图之前；启动对账将残留 running 置 interrupted，
  // 随后启动每日定时器并把只读 backupSummaryOf 注入数据地图的 BackupSource 槽位（DM-50、BK-14）。
  const backupExecutor = resolveBackupExecutor(input, servers.executor);
  const backup = wireBackup(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      backupRoot: input.backupRoot,
      databaseUrl: input.databaseUrl,
      serversExecutor: input.serversExecutor,
      git: input.projects?.git ?? createGitRunner(),
      ...clock,
      ...(input.backup === undefined ? {} : { backup: input.backup }),
    },
    { servers, projects, deploy: built, eventLog, executor: backupExecutor },
  );
  await backup.service.reconcileAtBoot();
  backup.service.start();
  const drExtension = await wireDrExtension(input, {
    backup,
    servers,
    projects,
    eventLog,
    backupExecutor,
  });

  // 数据地图（2026-12-04 T-0097 接线，设计 13「模块边界」）：接线和可替换件在 data-map-module.ts；对发布模块只问三条只读查询。
  // 排在发布模块之后、听端口之前：看一眼有没有发成过的绑定，有就约两个定时器的第一轮——约的是 60 秒之后的事，不拖启动。
  const dataMapBuilt = wireDataMap(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      serversExecutor: input.serversExecutor,
      git: input.projects?.git ?? createGitRunner(),
      ...clock,
      dataMap: {
        ...input.dataMap,
        // 测试显式传 backup: null 模拟未接入备份，传桩则用桩；未传时默认接真实备份模块（DM-50、BK-14）。
        backup:
          input.dataMap?.backup === null
            ? undefined
            : (input.dataMap?.backup ?? ((q) => backup.service.backupSummaryOf(q))),
      },
    },
    { servers, projects, deploy: built },
  );
  dataMap = dataMapBuilt;
  await dataMapBuilt.service.start();

  // 工程文档清扫循环仅在非 prod 模式启动（PA-24）。
  const projectDocs = wireProjectDocs(input, { projects, eventLog });
  if (!isProdFace) {
    await projectDocs.service.sweeper.sweepNow();
    projectDocs.service.sweeper.start();
  }
  // 数据工单模块（2026-12-03 T-0089，设计 09「模块边界」）：排在发布模块之后建（要用它的出口）；启动对账、清扫一轮、叫醒一拍都在 wireDataJobs 里。
  const jobs = await wireDataJobs(input, { servers, projects, deploy: built, eventLog });
  dataJobs = jobs;

  // 门户模块（2026-12-06 W2-P2-BE，设计 P2「模块边界」）：纯只读接线工程、发布、服务器与事件日志，无后台定时器。
  const portal = wirePortal(input, { projects, deploy: built, servers, eventLog });

  // 路由装填与部署面过滤在 compose-bindings.ts（2026-12-07 拆出，守住 compose.ts ≤ 400 行）。
  const mods = {
    system,
    identity,
    projects,
    sessions,
    queue,
    appTasks,
    batchDispatch,
    servers,
    deploy: built,
    inspection,
    aiGateway,
    feedback,
    projectDocs,
    dataJobs: jobs,
    backup,
    drExtension,
    dataMap: dataMapBuilt,
    portal,
  };
  const app = mountComposedApp(
    { log: input.log, publicOrigin: input.publicOrigin, isProdFace },
    mods,
  );

  return { app, eventLog, ...mods, bootId };
}
