import { createEventLog } from "@nexus/event-log";
import type { FaceBridgeModule } from "@nexus/face-bridge";
import type { FeedbackModule } from "@nexus/feedback";
import {
  createIdentityAclQueries,
  createIdentityModule,
  createIdentityRepo,
} from "@nexus/identity";
import {
  callerScope,
  createGitRunner,
  createProjectsModule,
  createProjectsRepo,
  devCallerScope,
  editCallerScope,
  type ProjectsModule,
} from "@nexus/projects";
import { createQueueModule } from "@nexus/queue";
import { createRealTimers } from "@nexus/timers";
import { createSystemModule, createSystemRepo } from "@nexus/system";
import { randomUUID } from "node:crypto";
import type { DataJobsModule } from "@nexus/data-jobs";
import type { DeployModule } from "@nexus/deploy";
import { wireAgentTopology } from "./agent-topology-module.ts";
import { wireAiGateway } from "./ai-gateway-module.ts";
import { wireAppTasks } from "./app-tasks-module.ts";
import { wireBatchDispatch } from "./batch-dispatch-module.ts";
import { mountComposedApp } from "./compose-bindings.ts";
import {
  bootCoreDevModules,
  bootDevDocsAndPreview,
  wireAndBootOpsModules,
} from "./compose-boot.ts";
import { buildFeedbackBridgeHooks, wireFaceBridge } from "./face-bridge-module.ts";
import { onTaskSettledFor, wireFeedback } from "./feedback-module.ts";
import { wirePortal } from "./portal-module.ts";
import { wirePreviewRelay } from "./preview-relay-module.ts";
import { wireProjectDocs } from "./project-docs-module.ts";
import { wireDataJobs } from "./data-jobs-module.ts";
import { wireSessions } from "./sessions-module.ts";
import { gitDeps } from "./git-module.ts";
import { wireHall } from "./hall-module.ts";
import { clientIp } from "./http/client-ip.ts";
import { wireCybernetics } from "./cybernetics-module.ts";
import { wireInspection } from "./inspection-module.ts";
import { wireLiterature } from "./literature-module.ts";
import { wireMcpGateway } from "./mcp-gateway-module.ts";
import { wireStalker } from "./stalker-module.ts";
import type { Composed, ComposeInput } from "./compose-types.ts";

// 可替换件、入参、产出三样 2026-12-03（T-0091 并入主干时）挪去 compose-types.ts：工程文档模块接进来之后这个文件过了 400 行（铁律 8）。
// 这里原样转出，引用方（main.ts、testing/ 下的夹具、各集成测试）不用改。
export type {
  AgentTopologyOptions,
  AiGatewayOptions,
  AppTasksOptions,
  BackupOptions,
  BatchDispatchOptions,
  Composed,
  ComposeInput,
  CyberneticsOptions,
  DataJobsOptions,
  DataMapOptions,
  DeployOptions,
  DrExtensionOptions,
  FaceBridgeOptions,
  HallOptions,
  InspectionOptions,
  LiteratureOptions,
  McpGatewayOptions,
  PortalOptions,
  PreviewRelayOptions,
  ProjectDocsOptions,
  ProjectsOptions,
  QueueOptions,
  ServersOptions,
  SessionsOptions,
  StalkerOptions,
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
  let faceBridgeRef: FaceBridgeModule | undefined;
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
    onRosterChanged: (items) => faceBridgeRef?.service.enqueueRosterBatch(items),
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
  const defaultCanSee = faceMode === "dev" ? devCallerScope : callerScope;
  const defaultCanEdit = faceMode === "dev" ? devCallerScope : editCallerScope;
  const projects = createProjectsModule({
    db: input.db,
    repo: input.projects?.repo ?? createProjectsRepo(),
    eventLog,
    root: input.projectsRoot,
    git: input.projects?.git ?? createGitRunner(),
    canSee: input.projects?.canSee ?? defaultCanSee,
    canEdit: input.projects?.canEdit ?? input.projects?.canSee ?? defaultCanEdit,
    groupExists: input.projects?.groupExists ?? identity.service.groupExists,
    aclQueries: input.projects?.aclQueries ?? createIdentityAclQueries(input.db),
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

  const mcpGateway = wireMcpGateway(input, { projects, inspection, eventLog });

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
      openhands: input.openhands,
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
      mcpGateway,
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
    canSeeProject: (caller, projectId) => projects.service.canEdit(caller, projectId),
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
  feedback = wireFeedback(input, {
    ...devQueueParts,
    bridgeHooks: buildFeedbackBridgeHooks(input, {
      eventLog,
      faceBridgeOf: () => faceBridgeRef,
    }),
  });
  const appTasks = wireAppTasks(input, devQueueParts);
  const batchDispatch = wireBatchDispatch(input, devQueueParts);

  // AI 网关模块（设计 P5，2026-12-06）：属于生产面模块，零依赖其他业务模块；
  // 在 all 与 prod 模式均启动，排在 faceBridge 与 cybernetics 之前，供跨面遥测快照与路由下发直接接入（2026-12-10 T-0121）。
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

  const faceBridge = wireFaceBridge(
    { ...input, faceMode },
    { identity, projects, aiGateway, eventLog },
  );
  faceBridgeRef = faceBridge;
  await faceBridge.service.start();

  const stalker = wireStalker(
    { db: input.db, log: input.log, ...clock, stalker: input.stalker },
    { projects, eventLog },
  );
  const literature = wireLiterature(
    {
      db: input.db,
      log: input.log,
      ...clock,
      literature: input.literature,
      fallbackInspect: input.sessions?.inspect,
    },
    { projects, inspection, eventLog },
  );
  const cybernetics = wireCybernetics(
    {
      db: input.db,
      log: input.log,
      ...clock,
      cybernetics: input.cybernetics,
      fallbackInspect: input.sessions?.inspect,
    },
    { projects, queue, faceBridge, aiGateway, inspection, eventLog },
  );
  const hall = wireHall(input.hall);

  // 开发面后台对账与常驻循环只在非 prod 模式下启动（规格 PA-24、设计 P1；抽入 compose-boot.ts 守 400 行红线）。
  if (!isProdFace) {
    await bootCoreDevModules({
      inspection,
      sessions,
      queue,
      feedback,
      stalker,
      literature,
      cybernetics,
    });
  }

  // 服务器、发布、备份、异地容灾扩展与数据地图的接线和启动在 compose-boot.ts（2026-12-07 随设计 D2 拆出，守住 compose.ts ≤ 400 行）。
  const {
    servers,
    deploy: built,
    backup,
    drExtension,
    dataMap: dataMapBuilt,
  } = await wireAndBootOpsModules(isProdFace, input, {
    identity,
    projects,
    eventLog,
    dataJobsOf: () => dataJobs,
  });
  deploy = built;

  const projectDocs = wireProjectDocs(input, { projects, eventLog });
  // 服务端开发预览中继（设计 D2，2026-12-07）：显式注入 SESSION_COOKIE 与 originAllowed，prod 模式不启动对账与清扫。
  const previewRelay = wirePreviewRelay(
    {
      db: input.db,
      log: input.log,
      projectsRoot: input.projectsRoot,
      dataDir: input.dataDir,
      previewRoot: input.previewRoot,
      publicOrigin: input.publicOrigin,
      git: input.projects?.git ?? createGitRunner(),
      ...clock,
      ...(input.previewRelay === undefined ? {} : { previewRelay: input.previewRelay }),
    },
    { projects, sessions, identity, eventLog },
  );
  if (!isProdFace) {
    await bootDevDocsAndPreview({ projectDocs, previewRelay });
  }
  // 数据工单模块（2026-12-03 T-0089，设计 09「模块边界」）：排在发布模块之后建（要用它的出口）；启动对账、清扫一轮、叫醒一拍都在 wireDataJobs 里。
  const jobs = await wireDataJobs(input, { servers, projects, deploy: built, eventLog });
  dataJobs = jobs;

  // 门户模块（2026-12-06 W2-P2-BE，设计 P2「模块边界」）：纯只读接线工程、发布、服务器与事件日志，无后台定时器。
  const portal = wirePortal(input, { projects, deploy: built, servers, eventLog });
  const agentTopology = wireAgentTopology(
    { ...input, fallbackInspect: input.sessions?.inspect },
    { isProdFace, projects, portal, queue, stalker, inspection, eventLog },
  );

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
    faceBridge,
    stalker,
    literature,
    mcpGateway,
    cybernetics,
    hall,
    agentTopology,
    projectDocs,
    previewRelay,
    dataJobs: jobs,
    backup,
    drExtension,
    dataMap: dataMapBuilt,
    portal,
  };
  const app = mountComposedApp(
    { log: input.log, publicOrigin: input.publicOrigin, faceMode },
    mods,
  );

  return { app, eventLog, ...mods, bootId };
}
