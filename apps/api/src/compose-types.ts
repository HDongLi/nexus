// compose-types.ts（2026-12-03，T-0091 并入主干时从 compose.ts 拆出）：组合根的入参、产出和各模块可替换件的类型。
// 这里只有类型，没有接线——接线在 compose.ts 的 composeApp。拆出来的原因：工程文档模块接进来之后 compose.ts 过了 400 行（铁律 8）。
// compose.ts 把这里的东西原样转出，引用方不用改。
import type { AgentTopologyModule } from "@nexus/agent-topology";
import type { AiGatewayLimits, AiGatewayModule } from "@nexus/ai-gateway";
import type { AppTasksModule } from "@nexus/app-tasks";
import type { BackupModule } from "@nexus/backup";
import type { BatchDispatchModule } from "@nexus/batch-dispatch";
import type { CyberneticsModule } from "@nexus/cybernetics";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { FaceBridgeModule } from "@nexus/face-bridge";
import type { FeedbackModule } from "@nexus/feedback";
import type { HallModule } from "@nexus/hall";
import type {
  FaceMode,
  IdentityModule,
  IdentityRepo,
  OidcHttpClient,
  OidcRuntimeConfig,
} from "@nexus/identity";
import type { LiteratureModule } from "@nexus/literature";
import type { McpGatewayModule } from "@nexus/mcp-gateway";
import type { OntologyModule } from "@nexus/ontology-module";
import type {
  EraseRepository,
  GitLimits,
  GitRunner,
  GroupExists,
  ProjectDeletionChecks,
  ProjectIdentityQueries,
  ProjectRepo,
  ProjectsModule,
  Visibility,
} from "@nexus/projects";
import type { QueueModule } from "@nexus/queue";
import type { InspectionModule } from "@nexus/inspection";
import type { OpenhandsRuntimeConfig, SessionsModule } from "@nexus/sessions";
import type { StalkerModule } from "@nexus/stalker-module";
import type { ServersModule } from "@nexus/servers";
import type { SystemModule } from "@nexus/system";
import type { DataMapModule } from "@nexus/data-map";
import type { DeployModule } from "@nexus/deploy";
import type { DrExtensionModule } from "@nexus/dr-extension";
import type { PortalModule } from "@nexus/portal";
import type { PreviewRelayModule } from "@nexus/preview-relay";
import type { ProjectDocsModule } from "@nexus/project-docs";
import type { DataJobsModule } from "@nexus/data-jobs";
import type { Logger } from "pino";
import type { AgentTopologyOptions as AgentTopologyWiringOptions } from "./agent-topology-module.ts";
import type { AiGatewayOptions as AiGatewayWiringOptions } from "./ai-gateway-module.ts";
import type { AppTasksOptions as AppTasksWiringOptions } from "./app-tasks-module.ts";
import type { createApp } from "./app.ts";
import type { BackupOptions as BackupWiringOptions } from "./backup-module.ts";
import type { BatchDispatchOptions as BatchDispatchWiringOptions } from "./batch-dispatch-module.ts";
import type { CyberneticsOptions as CyberneticsWiringOptions } from "./cybernetics-module.ts";
import type { DrExtensionRuntimeConfig } from "./config-dr-extension.ts";
import type { DataMapOptions as DataMapWiringOptions } from "./data-map-module.ts";
import type { DeployOptions as DeployWiringOptions } from "./deploy-module.ts";
import type { DrExtensionOptions as DrExtensionWiringOptions } from "./dr-extension-module.ts";
import type { FaceBridgeOptions as FaceBridgeWiringOptions } from "./face-bridge-module.ts";
import type { FeedbackOptions } from "./feedback-module.ts";
import type { PortalOptions as PortalWiringOptions } from "./portal-module.ts";
import type { PreviewRelayOptions as PreviewRelayWiringOptions } from "./preview-relay-module.ts";
import type { ProjectDocsOptions as ProjectDocsWiringOptions } from "./project-docs-module.ts";
import type { DataJobsOptions as DataJobsWiringOptions } from "./data-jobs-module.ts";
import type { SessionsOptions as SessionsWiringOptions } from "./sessions-module.ts";
import type { GitOptions } from "./git-module.ts";
import type { HallOptions as HallWiringOptions } from "./hall-module.ts";
import type { InspectionOptions as InspectionWiringOptions } from "./inspection-module.ts";
import type { LiteratureOptions as LiteratureWiringOptions } from "./literature-module.ts";
import type { McpGatewayRuntimeConfig } from "./config-mcp-gateway.ts";
import type { McpGatewayOptions as McpGatewayWiringOptions } from "./mcp-gateway-module.ts";
import type { OntologyOptions as OntologyWiringOptions } from "./ontology-module.ts";
import type { QueueOptions } from "./queue-module.ts";
import type { ServersOptions } from "./servers-module.ts";
import type { StalkerOptions as StalkerWiringOptions } from "./stalker-module.ts";

/** 工程模块的可替换件。不给就是真的；集成测试换进来（规格 P-10、P-20、P-22、P-43、G-31）。 */
export interface ProjectsOptions {
  /** 可见性判定：比如换成恒假、恒真（范围形状见 @nexus/projects 的 VisibilityScope）。 */
  canSee?: Visibility;
  /** 研发编辑范围判定（2026-12-10 T-0115）。不给时跟随自定义 canSee 或按 faceMode 取缺省编辑范围。 */
  canEdit?: Visibility;
  /** 「用户组在不在」的查询：换成恒假、恒真的桩验两条组路由的反应（规格 G-31）。 */
  groupExists?: GroupExists;
  /** 身份模块组摘要与批量用户/组存在性核验桩（2026-12-10 T-0115）。 */
  aclQueries?: ProjectIdentityQueries;
  /** git 执行器：比如换成会失败、会挂起的桩。 */
  git?: GitRunner;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚、刚建的仓库被扔掉（规格 P-20）。 */
  repo?: ProjectRepo;
  /** 删除前要问的三句：换成恒回「没有」的桩、会抛错的桩（规格 P-40、P-42）。 */
  deletionChecks?: ProjectDeletionChecks;
  /** 删仓库目录那一步：换成记调用的桩、失败的桩（规格 P-43）。 */
  erase?: EraseRepository;
  /** Git 端点的可替换件：执行器、定时器、两个上限（规格 GA-15 到 GA-20）。形状和接线在 git-module.ts。 */
  gitEndpoint?: GitOptions;
}

/** 会话模块的可替换件（规格 A-27、A-30 的验收缝）：形状和接线都在 sessions-module.ts。 */
export type SessionsOptions = SessionsWiringOptions;

// 队列、服务器两个模块的可替换件 2026-12-03（T-0095）挪去各自的接线文件（当时安检模块接进来，compose.ts 过了 400 行，铁律 8）。
export type { QueueOptions, ServersOptions };
/** 发布模块的可替换件（规格 RL-27、RL-62 的验收缝）：形状和接线都在 deploy-module.ts。 */
export type DeployOptions = DeployWiringOptions;
/** 安检模块的可替换件（规格 IN-12、IN-16、IN-27 的验收缝）：形状和接线都在 inspection-module.ts。 */
export type InspectionOptions = InspectionWiringOptions;
/** 工程文档模块的可替换件（规格 PD-42、PD-45 的验收缝）：形状和接线都在 project-docs-module.ts。 */
export type ProjectDocsOptions = ProjectDocsWiringOptions;
/** 数据工单模块的可替换件（规格 DJ-55、DJ-62 的验收缝）：形状和接线都在 data-jobs-module.ts。 */
export type DataJobsOptions = DataJobsWiringOptions;
/** 数据地图模块的可替换件（规格 DM-30、DM-31、DM-36、DM-50 的验收缝；2026-12-04 T-0097）：形状和接线都在 data-map-module.ts。 */
export type DataMapOptions = DataMapWiringOptions;
/** 门户模块的可替换件（设计 P2，2026-12-06 W2-P2-BE）：形状和接线都在 portal-module.ts。 */
export type PortalOptions = PortalWiringOptions;
/** 备份编排模块的可替换件（规格 BK-05..BK-17；2026-12-06 W2-P3-BE）：形状和接线都在 backup-module.ts。 */
export type BackupOptions = BackupWiringOptions;
/** 异地容灾与外部存活监控定制扩展可替换件（规格 DR-01..DR-18；2026-12-07 W5-P6-BE）：形状和接线都在 dr-extension-module.ts。 */
export type DrExtensionOptions = DrExtensionWiringOptions;
/** AI 网关模块的可替换件（设计 P5，2026-12-06）：形状和接线都在 ai-gateway-module.ts。 */
export type AiGatewayOptions = AiGatewayWiringOptions;
/** 托管应用任务投递模块的可替换件（设计 P4，2026-12-07）：形状和接线都在 app-tasks-module.ts。 */
export type AppTasksOptions = AppTasksWiringOptions;
/** 多工程批量派单模块的可替换件（设计 D3，2026-12-07）：形状和接线都在 batch-dispatch-module.ts。 */
export type BatchDispatchOptions = BatchDispatchWiringOptions;
/** 服务端预览中继模块的可替换件（设计 D2，2026-12-07）：形状和接线都在 preview-relay-module.ts。 */
export type PreviewRelayOptions = PreviewRelayWiringOptions;
/** 跨面协同桥运行时配置与测试可替换件（2026-12-10 T-0117）：形状和接线都在 face-bridge-module.ts。 */
export type FaceBridgeOptions = FaceBridgeWiringOptions;
/** 在途任务球权计分牌可替换件（2026-12-10 T-0120）：形状和接线都在 stalker-module.ts。 */
export type StalkerOptions = StalkerWiringOptions;
/** 纯粹文献馆可替换件（2026-12-10 T-0120）：形状和接线都在 literature-module.ts。 */
export type LiteratureOptions = LiteratureWiringOptions;
/** 去官僚化控制芯核可替换件（2026-12-10 T-0121）：形状和接线都在 cybernetics-module.ts。 */
export type CyberneticsOptions = CyberneticsWiringOptions;
/** 名人堂占位模块可替换件（2026-12-10 T-0120）：形状和接线都在 hall-module.ts。 */
export type HallOptions = HallWiringOptions;
/** 统一 Skill & MCP 反向代理安全网关可替换件（2026-12-11 T-0127）：形状和接线都在 mcp-gateway-module.ts。 */
export type McpGatewayOptions = McpGatewayWiringOptions;
/** 全系统职能 Agent 组织拓扑模块可替换件（2026-12-11 T-0129）：形状和接线都在 agent-topology-module.ts。 */
export type AgentTopologyOptions = AgentTopologyWiringOptions;
/** 企业纯粹客观语义本体模块可替换件（2026-12-12 T-0137）：形状和接线都在 ontology-module.ts。 */
export type OntologyOptions = OntologyWiringOptions;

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
  /** Git 端点的两个上限（配置项 GIT_MAX_BODY_MIB、GIT_TIMEOUT_SECONDS 换算来的，规格 GA-19）。不给就是缺省值。 */
  gitLimits?: GitLimits;
  /** 配置项 DATA_DIR：附件文件落在它下面的 attachments/（规格 A-39）。 */
  dataDir: string;
  /** 配置项 PROJECT_DOCS_ROOT。启动时已经建好；集成测试指到临时目录。 */
  projectDocsRoot: string;
  /** 工程文档模块的可替换件。不给就是真的。 */
  projectDocs?: ProjectDocsOptions;
  /** 配置项 DATA_JOBS_ROOT：数据工单的暂存盘。启动时已经建好；集成测试指一个临时目录进来。 */
  dataJobsRoot?: string | undefined;
  /** 数据工单模块的可替换件。不给就是真的。 */
  dataJobs?: DataJobsOptions;
  /**
   * 助手的种子（配置项 ASSISTANTS，规格 A-07 勘误；2026-12-02 T-0067 起退成种子）：只在助手表是空的时候灌一次，
   * 逐条过规则、坏的跳过并记警告，之后库是唯一来路。每项是没校验过的 JSON。缺省就是没有种子。
   */
  seedAssistants?: readonly unknown[];
  /** 配置项 CHAT_QUOTA（规格 A-24）。缺省 3。 */
  chatQuota?: number;
  /** 配置项 SANDBOX_QUOTA（规格 A-45）。缺省 2。 */
  sandboxQuota?: number;
  /** 回执要往哪打（NEXUS_SESSION_CREDENTIAL 之外的第三样平台环境，设计 04「进程」）。 */
  apiBase?: string;
  /** 常驻 OpenHands 服务运行时配置（2026-12-10 T-0113 §1.1）。 */
  openhands?: OpenhandsRuntimeConfig | undefined;
  /** 当前时间。测试拨表用，不给就是系统时钟。 */
  now?: () => Date;
  /** 身份模块的仓储。不给就是真的；集成测试换一份进来，比如写入之后故意抛错，验事件跟着回滚（规格 I-41）。 */
  repo?: IdentityRepo;
  /** 部署面模式（配置项 NEXUS_FACE_MODE，缺省 all；规格 PA-24）。 */
  faceMode?: FaceMode | undefined;
  /** OIDC 运行时配置；不给表示未启用 OIDC（规格 PA-10、PA-11）。 */
  oidc?: OidcRuntimeConfig | undefined;
  /** 未启用 OIDC 时 status 返回的提供方显示名，缺省「企业账号」。 */
  oidcProviderName?: string | undefined;
  /** OIDC HTTP 客户端可替换件；集成测试换内存桩，不发外网请求（规格 PA-16）。 */
  oidcClient?: OidcHttpClient | undefined;
  /** OIDC 状态票存活上限，缺省 1000（测试调小验 PA-14 有界驱逐）。 */
  oidcMaxStates?: number | undefined;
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
  /**
   * 配置项 INSPECTION_MODEL_CREDENTIAL（2026-12-03 T-0095，设计 12「组合根怎么接」）：模型层的凭据，只剩空白的已经当成没配。
   * 从运行平台那个账号的环境继承，平台的配置文件里不放密钥；只在内存里，不进库、日志、事件、响应。
   */
  inspectionModelCredential?: string | undefined;
  /** 安检模块的可替换件。不给就是真的。 */
  inspection?: InspectionOptions;
  /** 意见模块的可替换件。不给就是真的。 */
  feedback?: FeedbackOptions;
  /** 数据地图模块的可替换件（2026-12-04 T-0097）：执行器、仓储、定时器、调参、备份来源。不给默认接入备份模块，传 null 模拟未接入。 */
  dataMap?: DataMapOptions;
  /** 门户模块的可替换件（2026-12-06 W2-P2-BE）：仓储。不给就是真的。 */
  portal?: PortalOptions;
  /** 配置项 BACKUP_ROOT：平台本机注册表快照根目录。不给是 <DATA_DIR>/backups。 */
  backupRoot?: string | undefined;
  /** 配置项 DATABASE_URL：外部 PostgreSQL 时本机快照走 pg_dump，缺省走 PGlite 逻辑快照。 */
  databaseUrl?: string | undefined;
  /** 备份模块的可替换件（2026-12-06 W2-P3-BE）：执行器、仓储、定时器、调参、本机快照写入器。不给就是真的。 */
  backup?: BackupOptions;
  /** AI 网关四项运行上限（由配置项 AI_GATEWAY_* 换算传入，2026-12-06）。 */
  aiGatewayLimits?: Partial<AiGatewayLimits>;
  /** AI 网关模块的可替换件（仓储、定时器、环境变量查询器、调参）。不给就是真的。 */
  aiGateway?: AiGatewayOptions;
  /** 托管应用任务投递模块的可替换件（仓储、入队桩、工程存在性桩、调参）。不给就是真的。 */
  appTasks?: AppTasksOptions;
  /** 多工程批量派单模块的可替换件（入队桩、可见性桩、调参）。不给就是真的。 */
  batchDispatch?: BatchDispatchOptions;
  /** 异地容灾与外部存活监控定制扩展的环境变量解析结果（DR-06、DR-07）。 */
  drExtensionConfig?: DrExtensionRuntimeConfig | undefined;
  /** 异地容灾与外部存活监控定制扩展的可替换件（对象存储桩、监控桩、执行器、仓储、暂存目录、调参）。 */
  drExtension?: DrExtensionOptions;
  /** 配置项 PREVIEW_ROOT：服务端预览运行与日志根目录。不给是 <DATA_DIR>/previews。 */
  previewRoot?: string | undefined;
  /** 服务端预览中继模块的可替换件（端口池、拉起器、探活器、定时器、仓储、调参）。不给就是真的。 */
  previewRelay?: PreviewRelayOptions;
  /** 跨面协同桥运行时配置与测试可替换件（2026-12-10 T-0117）。不给为 disabled。 */
  faceBridge?: FaceBridgeOptions | undefined;
  /** 在途任务球权计分牌可替换件（2026-12-10 T-0120）。 */
  stalker?: StalkerOptions | undefined;
  /** 纯粹文献馆可替换件（2026-12-10 T-0120）。 */
  literature?: LiteratureOptions | undefined;
  /** 去官僚化控制芯核可替换件（2026-12-10 T-0121）。 */
  cybernetics?: CyberneticsOptions | undefined;
  /** 名人堂占位模块可替换件（2026-12-10 T-0120）。 */
  hall?: HallOptions | undefined;
  /** 统一 Skill & MCP 反向代理安全网关环境变量配置（2026-12-11 T-0127）。 */
  mcpGatewayConfig?: McpGatewayRuntimeConfig | undefined;
  /** 统一 Skill & MCP 反向代理安全网关可替换件（2026-12-11 T-0127）。 */
  mcpGateway?: McpGatewayOptions | undefined;
  /** 全系统职能 Agent 组织拓扑可替换件（2026-12-11 T-0129）。 */
  agentTopology?: AgentTopologyOptions | undefined;
  /** 企业纯粹客观语义本体可替换件（2026-12-12 T-0137）。 */
  ontology?: OntologyOptions | undefined;
}

export interface Composed {
  app: ReturnType<typeof createApp>["app"];
  eventLog: EventLog;
  system: SystemModule;
  identity: IdentityModule;
  projects: ProjectsModule;
  sessions: SessionsModule;
  queue: QueueModule;
  appTasks: AppTasksModule;
  batchDispatch: BatchDispatchModule;
  servers: ServersModule;
  deploy: DeployModule;
  inspection: InspectionModule;
  aiGateway: AiGatewayModule;
  feedback: FeedbackModule;
  faceBridge: FaceBridgeModule;
  stalker: StalkerModule;
  literature: LiteratureModule;
  mcpGateway: McpGatewayModule;
  cybernetics: CyberneticsModule;
  ontology: OntologyModule;
  hall: HallModule;
  agentTopology: AgentTopologyModule;
  projectDocs: ProjectDocsModule;
  previewRelay: PreviewRelayModule;
  dataJobs: DataJobsModule;
  backup: BackupModule;
  drExtension: DrExtensionModule;
  dataMap: DataMapModule;
  portal: PortalModule;
  /** 这一轮启动的编号，把这一轮的日志和事件串起来。 */
  bootId: string;
}
