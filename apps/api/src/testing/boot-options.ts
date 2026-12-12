// boot-options.ts（2026-12-03，T-0091 并入主干时从 kit.ts 拆出）：集成测试夹具 boot() 的入参。只有类型，没有代码。
// 拆出来的原因：工程文档模块接进来之后 kit.ts 过了 400 行（铁律 8）。
import type { Db } from "@nexus/db";
import type { ComposeInput, ProjectsOptions } from "../compose.ts";
// Clock、MemoryLog 还在 kit.ts（很多夹具从那里取）：这里只借类型，运行时没有互相引用。
import type { Clock, MemoryLog } from "./clock.ts";

type IdentityRepoInput = ComposeInput["repo"];

/** 照启动时那份接线装一个应用（kit.ts 的 boot）时可以给的入参。不给的都是启动时的缺省值。 */
export interface BootOptions {
  db: Db;
  clock?: Clock;
  log?: MemoryLog;
  publicOrigin?: string | undefined;
  faceMode?: ComposeInput["faceMode"];
  passwordMinLength?: number;
  repo?: IdentityRepoInput;
  /** 工程仓库的根目录。建工程的用例必须指一个临时目录进来。 */
  projectsRoot?: string;
  /** 附件文件的数据目录（DATA_DIR）。会话的用例指一个临时目录进来。 */
  dataDir?: string;
  /**
   * 助手的种子（ASSISTANTS）。会话的用例给假助手的配置。语义是「换成这一份」（2026-12-02 T-0067，设计 04b）：
   * 给了就先清空助手表、再当种子灌进去——产品代码里种子只在表空时灌，测试现场自己先清，产品代码不动。
   */
  assistants?: readonly unknown[];
  /** 试一下的单次上界（设计 04b「预算」）。缺省 30 秒；测试拨小。 */
  probeTimeoutMs?: number;
  chatQuota?: number;
  /** 配置项 SANDBOX_QUOTA（规格 A-45）。缺省 2。 */
  sandboxQuota?: number;
  /** 回执要往哪打（NEXUS_API_BASE）。 */
  apiBase?: string;
  /** 常驻 OpenHands 服务运行时配置（2026-12-10 T-0113 §1.1）。 */
  openhands?: ComposeInput["openhands"];
  /** 工程模块的可替换件：可见性判定、git 执行器、仓储、Git 端点的三样（执行器、定时器、两个上限）。 */
  projects?: ProjectsOptions;
  /** Git 端点的两个上限（配置项换算来的那份；工程模块的可替换件里给了 limits 就以它为准）。 */
  gitLimits?: ComposeInput["gitLimits"];
  /** 会话模块的可替换件：检查件、拉起器、检出抽取、仓储、定时器（规格 A-27、A-30 的验收缝）。 */
  sessions?: ComposeInput["sessions"];
  /** 队列模块的可替换件：仓储、定时器、时长与上限（规格 Q-45、Q-55 的验收缝）。 */
  queue?: ComposeInput["queue"];
  /** 托管应用任务投递模块的可替换件：仓储、入队桩、工程存在性桩、调参（设计 P4，2026-12-07）。 */
  appTasks?: ComposeInput["appTasks"];
  /** 多工程批量派单模块的可替换件：入队桩、可见性桩、调参（设计 D3，2026-12-07）。 */
  batchDispatch?: ComposeInput["batchDispatch"];
  /** 配置项 DEPLOY_KEY_FILE：部署钥匙文件的位置（规格 RL-14）。不给就是平台没有部署钥匙。 */
  deployKeyFile?: string;
  /** 配置项 SERVERS_EXECUTOR：集成测试直接给执行器，通常用不着它。 */
  serversExecutor?: ComposeInput["serversExecutor"];
  /** 服务器模块的可替换件：执行器、仓储、定时器、可见性判定、组在不在、时长与上限（规格 RL-08、RL-09、RL-21、RL-62 的验收缝）。 */
  servers?: ComposeInput["servers"];
  /** 发布模块的可替换件：执行器、仓储、定时器、时长（规格 RL-27、RL-62 的验收缝）。 */
  deploy?: ComposeInput["deploy"];
  /** 数据地图模块的可替换件：执行器、仓储、定时器、调参、备份来源（规格 DM-30、DM-31、DM-36、DM-50 的验收缝；2026-12-04 T-0097）。 */
  dataMap?: ComposeInput["dataMap"];
  /** 配置项 INSPECTION_MODEL_CREDENTIAL：模型层的凭据（规格 IN-10）。 */
  inspectionModelCredential?: string | undefined;
  /** 安检模块的可替换件：仓储、定时器、时长与上限（规格 IN-12、IN-16、IN-27 的验收缝）。 */
  inspection?: ComposeInput["inspection"];
  /** AI 网关运行上限（配置项 AI_GATEWAY_* 换算来的那份）。 */
  aiGatewayLimits?: ComposeInput["aiGatewayLimits"];
  /** AI 网关模块的可替换件：仓储、定时器、环境变量查询器、调参（设计 P5，2026-12-06）。 */
  aiGateway?: ComposeInput["aiGateway"];
  /** 意见模块的可替换件：仓储、点赞的仓储、事实查询的桩、限频窗口（规格 FB-24、FB-25、FB-37 的验收缝）。 */
  feedback?: ComposeInput["feedback"];
  /** 数据工单模块的可替换件：执行器、仓储、定时器、时长、暂存根（规格 DJ-55、DJ-62 的验收缝）。 */
  dataJobs?: ComposeInput["dataJobs"];
  /** 配置项 PROJECT_DOCS_ROOT。缺省本进程临时目录下的 project-docs，不建出来；工程文档的用例指一个临时目录进来。 */
  projectDocsRoot?: string;
  /** 工程文档模块的可替换件：仓储、定时器、调参、可见性判定、文件系统那一层（规格 PD-42、PD-45 的验收缝）。 */
  projectDocs?: ComposeInput["projectDocs"];
  /** 异地容灾与外部存活监控定制扩展运行时配置（DR-06、DR-07）。 */
  drExtensionConfig?: ComposeInput["drExtensionConfig"];
  /** 异地容灾与外部存活监控定制扩展可替换件（对象存储桩、监控桩、执行器、仓储、暂存目录、调参）。 */
  drExtension?: ComposeInput["drExtension"];
  /** 配置项 PREVIEW_ROOT：服务端预览运行与日志根目录。缺省 <dataDir>/previews。 */
  previewRoot?: string;
  /** 服务端预览中继模块的可替换件：端口池、拉起器、探活器、定时器、仓储、调参（设计 D2，2026-12-07）。 */
  previewRelay?: ComposeInput["previewRelay"];
  /** 跨面协同桥运行时配置与测试可替换件（2026-12-10 T-0117）。 */
  faceBridge?: ComposeInput["faceBridge"];
  /** 在途任务球权计分牌可替换件（2026-12-10 T-0120）。 */
  stalker?: ComposeInput["stalker"];
  /** 纯粹文献馆可替换件（2026-12-10 T-0120）。 */
  literature?: ComposeInput["literature"];
  /** 企业纯粹客观语义本体可替换件（2026-12-12 T-0137）。 */
  ontology?: ComposeInput["ontology"];
  /** 名人堂占位可替换件（2026-12-10 T-0120）。 */
  hall?: ComposeInput["hall"];
  /** 统一 Skill & MCP 反向代理安全网关环境变量配置（2026-12-11 T-0127）。 */
  mcpGatewayConfig?: ComposeInput["mcpGatewayConfig"];
  /** 统一 Skill & MCP 反向代理安全网关可替换件（2026-12-11 T-0127）。 */
  mcpGateway?: ComposeInput["mcpGateway"];
}
