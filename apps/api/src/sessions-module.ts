import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { McpGatewayModule } from "@nexus/mcp-gateway";
import { projectRepoPath, type GitRunner, type ProjectsModule } from "@nexus/projects";
import {
  createArchiveExtractor,
  createSessionsModule,
  createSpawnLauncher,
  type Inspection,
  type OpenhandsRuntimeConfig,
  type ProcessLauncher,
  type SessionsDeps,
  type SessionsModule,
  type SessionsRepo,
  type WorkspaceExtractor,
} from "@nexus/sessions";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";
import { join } from "node:path";

/**
 * 会话模块的组合根接线（设计 04「模块边界」）。2026-12-02 T-0067 从 compose.ts 搬出来：助手那一张卡和删除工程那一张卡
 * 各往 compose.ts 加了几行，合起来超了 400 行，照 deploy-module.ts 的先例拆。这里只有装配，没有业务（主张 P4）。
 */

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
  /** 试一下的单次上界（设计 04b「预算」：30 秒）。集成测试拨小，不真等 30 秒。 */
  probeTimeoutMs?: number;
  /**
   * 一条消息落了轨迹之后的那一声（2026-12-03 T-0095，设计 12 裁决 1 的 A）：组合根把安检模块的事后问接进来；
   * 集成测试换成记数的桩。不给就接到调用方给的那一条。
   */
  onMessageInspected?: SessionsDeps["onMessageInspected"];
  /** 常驻 OpenHands 服务运行时配置（2026-12-10 T-0113 §1.1）。 */
  openhands?: OpenhandsRuntimeConfig | undefined;
  /** 统一网关工程能力解析窄端口覆盖桩（2026-12-11 T-0127 §1.5）。 */
  resolveProjectCapabilities?: SessionsDeps["resolveProjectCapabilities"];
}

export interface SessionsWiringInput {
  db: Db;
  log: Logger;
  /** 配置项 PROJECTS_ROOT、DATA_DIR。 */
  projectsRoot: string;
  dataDir: string;
  /** 工程模块的 git 执行器：会话模块跟着用同一个（测试换了桩，两边一起换）。 */
  git: GitRunner;
  /** 常驻 OpenHands 服务运行时注入（2026-12-10 T-0113 §1.1）。 */
  openhands?: OpenhandsRuntimeConfig | undefined;
  /** 配置项 ASSISTANTS：助手的种子，只在助手表是空的时候灌一次（规格 A-07 勘误）。 */
  seedAssistants?: readonly unknown[] | undefined;
  /** 配置项 CHAT_QUOTA（规格 A-24）。缺省 3。 */
  chatQuota?: number | undefined;
  /** 配置项 SANDBOX_QUOTA（规格 A-45）。缺省 2。 */
  sandboxQuota?: number | undefined;
  /** 回执要往哪打（NEXUS_API_BASE 之外的第三样平台环境，设计 04「进程」）。 */
  apiBase?: string | undefined;
  now?: () => Date;
  sessions?: SessionsOptions | undefined;
}

/**
 * 会话模块与工程模块是 ADR 0006 的第一种关系（sessions → projects 单向）：运行时只调三个只读出口——
 * canSee / slugOf / projectRepoPath。合入成功那一刻的回调由调用方接进来：发布模块在会话模块之后才建，
 * 所以那一头的接线留在 compose.ts（同 onMerged 的原注，T-0028）。
 *
 * 安检那两样也由调用方接进来（2026-12-03 T-0095，设计 12「组合根怎么接」）：检查件缺省取安检模块的（闸包着规则层），
 * 测试经 sessions.inspect 换桩照旧；落轨迹之后的那一声缺省接到安检模块的事后问，测试经 sessions.onMessageInspected 换成桩。
 * 会话模块不 import 安检（依赖方向：安检到会话单向，规格 IN-08）。
 */
export function wireSessions(
  input: SessionsWiringInput,
  parts: {
    projects: ProjectsModule;
    eventLog: EventLog;
    /** 一定要给一条（测试要「不接」就给空函数）：模块那一头是可省的字段，这里不给就落成「可能是 undefined」，过不了严格的可选属性检查。 */
    onMerged: NonNullable<SessionsDeps["onMerged"]>;
    /** 安检模块的两样，组合根给：交给会话和队列的检查件、落轨迹之后的那一声。 */
    inspection: {
      inspect: Inspection;
      onMessageInspected: NonNullable<SessionsDeps["onMessageInspected"]>;
    };
    mcpGateway?: Pick<McpGatewayModule, "service"> | undefined;
  },
): SessionsModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.sessions;
  const resolveCaps =
    options?.resolveProjectCapabilities ??
    (parts.mcpGateway === undefined
      ? undefined
      : (projectId: string) => parts.mcpGateway!.service.resolveOpenhandsCapabilities(projectId));
  return createSessionsModule({
    db: input.db,
    eventLog: parts.eventLog,
    projectsRoot: input.projectsRoot,
    dataDir: input.dataDir,
    git: input.git,
    canSeeProject: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
    listVisibleProjects: (caller) =>
      parts.projects.service.listEditable(caller).then((rows) => rows.map((row) => row.id)),
    slugOf: (projectId) => parts.projects.service.slugOf(projectId),
    projectRepoPath: (projectId) => projectRepoPath(input.projectsRoot, projectId),
    ...(input.seedAssistants === undefined ? {} : { seedAssistants: input.seedAssistants }),
    ...(input.chatQuota === undefined ? {} : { chatQuota: input.chatQuota }),
    ...(input.sandboxQuota === undefined ? {} : { sandboxQuota: input.sandboxQuota }),
    ...(input.apiBase === undefined ? {} : { apiBase: input.apiBase }),
    ...((options?.openhands ?? input.openhands) === undefined
      ? {}
      : { openhands: options?.openhands ?? input.openhands }),
    ...(resolveCaps === undefined ? {} : { resolveProjectCapabilities: resolveCaps }),
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
    // 回调是「叫醒」：发布模块重算待发布、查自动发布，不等待。测试换成记数的桩；不给就接到调用方给的那一条。
    onMerged: options?.onMerged ?? parts.onMerged,
    // 安检的两样同上：测试换了桩就走桩，不给就是安检模块那一件（和队列模块用的是同一件）。
    onMessageInspected: options?.onMessageInspected ?? parts.inspection.onMessageInspected,
    inspect: options?.inspect ?? parts.inspection.inspect,
    launcher: options?.launcher ?? createSpawnLauncher(),
    extractWorkspace:
      options?.extractWorkspace ??
      createArchiveExtractor({
        git: input.git,
        scratchDir: join(input.projectsRoot, ".tmp"),
      }),
    log: input.log,
    ...clock,
  });
}
