import type { CurrentUser } from "@nexus/http-kit";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { GitRunner } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import { join } from "node:path";
import type { PlatformCommand } from "./adapter.ts";
import type { Inspection } from "./inspection.ts";
import { payloadSchemas } from "./events.ts";
import type {
  AppendEntryInput,
  AssistantRecord,
  EntryRow,
  SessionRow,
  SessionsRepo,
} from "./repo.ts";
import { ENTRY_MAX_CODEPOINTS, TASK_NAME_PATTERN, codepoints } from "./schemas.ts";

/**
 * 会话模块的共享形状：调用者、依赖、长度与时限的初值。
 * 时长与长度类是模块常量（规格的初值，设计 04「配置」），构造参数都能替换——测试拨表、换桩靠这个。
 */

/**
 * 调用者：形状同工程模块的 Caller（设计 04「模块边界」）。组编号由访问闸在认证时放进请求上下文
 * （G-34 的同一条接法），处理函数组装给模块；会话模块对身份模块零运行时调用。
 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

// 规则与上限（任务名的式子、码点的数法、各处上限）住 schemas.ts，三方共用、不抄第二遍；这里按需转出口给用例文件。
export { TASK_NAME_PATTERN, codepoints };
/** 附件上限：图片 10 MB，其他 20 MB（规格 A-39，沿用旧值）。 */
export const ATTACHMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** 附件保留 14 天（规格 A-43）；清理启动时一遍、之后每 6 小时一遍。 */
export const ATTACHMENT_RETENTION_DAYS = 14;
export const ATTACHMENT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 代理拉起后 60 秒没就绪：结束进程，reason 是 start_timeout（规格 A-14）。 */
export const START_TIMEOUT_MS = 60_000;
/** 请代理退出时等 10 秒，还在就强杀（规格 A-17）。 */
export const STOP_GRACE_MS = 10_000;
/** 人发的消息投递后 60 秒没听到开始处理：轨迹里记一条系统条目（规格 A-22）。 */
export const NO_RESPONSE_MS = 60_000;
/** SSE 流的心跳间隔（设计 04「契约」：15 秒一行注释）。 */
export const STREAM_HEARTBEAT_MS = 15_000;
/** 会话凭据的长度：32 字节随机数、base64url（设计 04「进程」）。 */
export const CREDENTIAL_BYTES = 32;
/** 任务分支的前缀（设计 04「沙盒与合入」：nexus-task/<任务名>）。 */
export const SANDBOX_BRANCH_PREFIX = "nexus-task/";
/**
 * 废弃时等进程死透的封顶（设计 04 裁决 3：终点动作不留宽限，当场强杀、5 秒封顶）。
 * A-57 的教训是防代理往被摘的目录里写。
 */
export const DISCARD_KILL_MS = 5_000;
/**
 * 合入收回时等进程退出的宽限（设计 04「沙盒与合入」第 7 步：短宽限停掉会话进程）。
 * 比停止路由的 10 秒短：合入的预算是 2 秒（设计 04「预算」），等不起太久；
 * 等不到也照收（收不干净不算合入失败，A-54），强删靠 worktree remove --force 兜底。
 */
export const MERGE_RECLAIM_GRACE_MS = 2_000;
/** 任务工作树的目录规则（设计 04「形状」）：<PROJECTS_ROOT>/.sandboxes/<工程编号>/<任务名>/。 */
export function sandboxWorktreeDir(projectsRoot: string, projectId: string, task: string): string {
  return join(projectsRoot, ".sandboxes", projectId, task);
}
/** 合入临时树的目录规则：<PROJECTS_ROOT>/.merge/<沙盒编号>/。成败都收（设计 04「形状」）。 */
export function mergeTempDir(projectsRoot: string, sandboxId: string): string {
  return join(projectsRoot, ".merge", sandboxId);
}

/**
 * 工程级的合入/废弃互斥锁（设计 04「沙盒与合入」第 1 步）：同一工程同一时刻只跑一个合入或废弃。
 * 进程内的按工程排队，不占数据库锁——锁横跨多次 git，占库锁会把事务拖过子进程。
 * 键是工程编号；等前一个跑完（成败都算）才轮到自己。平台是单进程的（2026-11-29 实现定下），
 * 多实例那天的第二道保险是落锤的 update-ref CAS（merge.ts）。
 */
export interface ProjectLocks {
  run<T>(projectId: string, work: () => Promise<T>): Promise<T>;
}

export function createProjectLocks(): ProjectLocks {
  const tails = new Map<string, Promise<void>>();
  return {
    run(projectId, work) {
      const tail = tails.get(projectId) ?? Promise.resolve();
      const result = tail.then(work);
      // 新尾巴无论成败都算跑完：一个用例的失败不拖死排它后面的（它照常拿到锁）。
      tails.set(
        projectId,
        result.then(
          () => undefined,
          () => undefined,
        ),
      );
      return result;
    },
  };
}

/**
 * 建一个会话行的入参（lifecycle 的两个 insert 用；主键之外的库列由仓储补）。
 * createdById 自 2026-11-29（第 5 片加盖）起可以是 null：平台建的沙盒会话没有创建人（规格 Q-19）。
 */
export interface NewSessionRow {
  id: string;
  projectId: string;
  kind: "main" | "chat" | "sandbox";
  name: string;
  assistant: string;
  createdById: string | null | undefined;
  sandboxId?: string;
}

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface SessionsLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  /** 事件性的信息（进程结束、对账的结果）。缺省实现可以不给：不记也不影响行为。 */
  info?(info: Record<string, unknown>, message: string): void;
}

// 定时器 2026-11-30 搬进基础包 @nexus/timers（设计 06b「定时器小包」）：这里不再定义，各文件从包里拿。

/**
 * 一个被拉起的代理进程。监管器只认这个形状，不认 child_process：
 * 缺省实现是 spawn（detached: false），测试换成桩（挂起不就绪、当场抛错的）。
 */
export interface LaunchedProcess {
  readonly pid: number | undefined;
  /** 往代理的标准输入写一行命令。进程已死或写不进去时拒绝。 */
  writeLine(line: string): void;
  /** 代理的标准输出：NDJSON 一行一个事件。 */
  readonly stdout: NodeJS.ReadableStream | null;
  /** 代理的标准错误：监管器只把它消费掉（不消费，话多的代理会把自己堵死在管道缓冲上）。 */
  readonly stderr: NodeJS.ReadableStream | null;
  /** 进程退出了（正常与被杀都算），回调带着退出码，只调一次。拉不起来的也算退出：退出码是 null，第二个参数是底层的原因（2026-12-02 T-0067 加，试一下要把它翻成人话）。 */
  onExit(callback: (code: number | null, error?: Error) => void): void;
  /** 请代理退出：POSIX 是 SIGTERM；Windows 的终止无从商量，直接落（宽限只对商量得动的进程有意义）。 */
  requestExit(): void;
  /** 强杀整棵进程树（A-64；助手的命令行常带子进程，只杀直系会留孙子，Windows 用 taskkill /T /F）。 */
  forceKill(): Promise<void>;
}

/** 代理进程怎么拉起（A-27 的验收缝）：给命令、环境和（说会话的）工作目录，回一个被监管的进程。 */
export type ProcessLauncher = (options: {
  command: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string | undefined;
}) => LaunchedProcess;

/** lastExit.reason 的五个值（规格 A-01 的表）。 */
export type ExitReason = "person" | "platform" | "platform_restart" | "start_timeout" | "exited";

/** 拉起一个代理的动因：就绪时发 sessions.session.started 带它（A-67）。2026-11-29 第 5 片加盖加 queue：队列带起的。 */
export type LaunchCause = "person" | "message" | "sandbox_conflict" | "queue";

/** 待投递的一条消息：平台的命令加它的序号（A-13 的就绪前排队）。写成哪一行由这个进程的适配器在投的那一刻翻（2026-12-02 T-0068）。 */
export interface DeliveryItem {
  readonly seq: number;
  readonly command: PlatformCommand;
}

/** SSE 流推给页面的一条消息：一条新条目，或者会话状态的一次变化。 */
export type StreamMessage =
  | { kind: "entry"; entry: unknown }
  | { kind: "status"; session: unknown };

/**
 * 进程监管器（设计 04「进程」）：它是组合根构造模块时建的一个普通对象，不是单例服务、不自带线程。
 * 会话进程不是后台工作线程，是请求触发的、有登记可查、关停钩子会逐个收掉的孩子（铁律 15 的相容理由）；
 * 真正常驻的只有附件清理那一个定时器（A-43），它 unref、关停时清、不碰请求路径。
 */
export interface Supervisor {
  /** 这个会话现在有没有一个登记着的代理进程（starting 或 running 的都算）。 */
  isLive(sessionId: string): boolean;
  /** 会话现在是不是在处理一轮（工作态只由代理的事件决定，A-16）。 */
  isWorking(sessionId: string): boolean;
  /**
   * 拉起一个代理进程：铸凭据、写凭据行、置 starting、登记、踢进程（A-25、A-13）。
   * 回 "already" 表示它已经登记着（A-12 幂等的内存半边）；"failed" 是拉不起来（调用方回 500）。
   */
  launch(input: {
    session: SessionRow;
    assistant: AssistantRecord;
    /**
     * 启动的动因与操作者：就绪时发 sessions.session.started 用（A-67）。
     * actorId 自 2026-11-29（第 5 片加盖）起可以没有：平台自己带起的没有操作者，started 里就不带 actorId。
     */
    cause: LaunchCause;
    actorId: string | undefined;
    traceId: string | undefined;
    /**
     * 说会话的检出目录（A-15）：进程的 cwd，进程结束就收回。
     * 沙盒会话不给这个字段——任务工作树的收回归合入与废弃管（A-54、A-57），进程退出不摘；
     * 它的工作目录走下面单独的 cwd（2026-11-29，T-0029 定下）。
     */
    workspaceDir: string | undefined;
    /** 沙盒会话的任务工作树：只当工作目录，不随进程退出收回。 */
    cwd?: string | undefined;
  }): Promise<"launched" | "already" | "failed">;
  /** 请代理退出：立即回，宽限强杀序列在后台走完（A-17、设计 04「进程」）。没有登记时回 false。 */
  requestStop(input: {
    sessionId: string;
    reason: Exclude<ExitReason, "platform_restart">;
    actorId?: string | undefined;
    traceId?: string | undefined;
    graceMs?: number | undefined;
  }): boolean;
  /** 就绪前排队的消息进这里；ready 一到按 seq 顺序逐条写、逐条置 delivered（A-13）。 */
  enqueueDelivery(sessionId: string, item: DeliveryItem): void;
  /** 进程已就绪时的立即投递：写 stdin、标 delivered、武装没响应提醒（A-22）。投不进回 false。 */
  deliverNow(sessionId: string, item: DeliveryItem): Promise<boolean>;
  /** 打断本轮：给代理发 interrupt 命令（A-18）。进程上的其余反应由它自己的事件走。 */
  sendInterrupt(sessionId: string): boolean;
  /** SSE 流的广播：订阅一个会话的条目与状态（设计 04「契约」第十八条）。回退订函数。 */
  subscribe(sessionId: string, listener: (message: StreamMessage) => void): () => void;
  /** 有新条目时由写条目的路径调（含代理交出的与系统条目）。 */
  publishEntry(sessionId: string, entry: unknown): void;
  /** 会话行变了（状态、工作态、lastSeq）时调。 */
  publishStatus(sessionId: string, session: unknown): void;
  /** 平台关停：逐个请退、宽限、强杀，等全部落定再退进程（A-64）。 */
  stopAll(): Promise<void>;
  /**
   * 等一个会话的进程落定：没有登记、或已终结就立即回真；超时回假。
   * 重置要等旧进程死透再起新的（A-19），废弃要先确认进程死透再摘目录（A-57，T-0029 接）。
   */
  awaitExit(sessionId: string, timeoutMs: number): Promise<boolean>;
  /** 清掉本监管器登记的所有定时器（关停钩子用；附件清理的定时器归 attachments，不在这份清单里）。 */
  dispose(): void;
  /** 重启对账的会话半边（A-65、A-66）：置 stopped、记系统条目、删凭据、说明未送达。 */
  reconcileAtBoot(): Promise<void>;
}

/**
 * 说会话的检出怎么抽（规格 A-15：默认分支当时提交的一份检出、里面没有 .git）。
 * 缺省实现走 git archive 加 tar；测试换成把几个文件抄进目录的桩，不为一条断言起两回子进程。
 */
export type WorkspaceExtractor = (input: {
  repoPath: string;
  branch: string;
  targetDir: string;
}) => Promise<void>;

export interface SessionsDeps {
  db: Db;
  repo?: SessionsRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 工程裸仓库的根（配置项 PROJECTS_ROOT）。沙盒、工作树、临时树都在它下面（设计 04「形状」）。 */
  projectsRoot: string;
  /** 附件文件的落点（配置项 DATA_DIR，文件在它下面的 attachments/）。 */
  dataDir: string;
  /** git 执行器，带超时（规格 A-56 的同一条规矩，执行器复用工程模块出口）。 */
  git: GitRunner;
  /** 看不看得见一个工程（A-05、G-32）。工程模块的 service.canSee 接进来；测试换桩。 */
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  /** 看得见的工程编号的清单（总览 A-08 要枚举）。工程模块的清单出口给的；测试换桩。 */
  listVisibleProjects(caller: Caller): Promise<string[]>;
  /** 工程短名（A-50 合入说明带短名用）。工程模块的 service.slugOf 接进来。 */
  slugOf(projectId: string): Promise<string | undefined>;
  /** 裸仓库的目录规则（P-19）。工程模块的 projectRepoPath 接进来，规则只写一处。 */
  projectRepoPath(projectId: string): string;
  /**
   * 助手的种子（配置项 ASSISTANTS，规格 A-07 勘误；2026-12-02 T-0067 起环境变量退成种子）：助手表是空的
   * 时候灌一次，逐条过规则、坏的跳过，之后库是唯一来路。每项是没校验过的 JSON（config.ts 只查是合法的 JSON
   * 数组）。不给就是没有种子。
   */
  seedAssistants?: readonly unknown[];
  /** 试一下的单次上界（设计 04b「预算」：30 秒，ADR 0007 式的例外），测试拨小；为什么在 assistant-probe.ts。 */
  probeTimeoutMs?: number;
  /**
   * 回执要往哪打（环境变量 NEXUS_API_BASE，设计 04「进程」）。应用按 PUBLIC_ORIGIN 或本机端口拼；
   * 没给就是空串——代理往哪儿交回执是它自己的配置问题，平台不猜。
   */
  apiBase?: string;
  /** 每工程在跑聊天位的上限（规格 A-24，缺省 3）。 */
  chatQuota?: number;
  /** 每工程在役沙盒的上限（规格 A-45，缺省 2；本卡只透传，闸在 T-0029 落）。 */
  sandboxQuota?: number;
  /** 检查件（规格 A-30）。缺省规则层；测试换恒拦、恒放行的桩。 */
  inspect?: Inspection;
  /** 合入成功那一刻的回调（2026-11-30 第二波，设计 06b「自动发布」；规格 RL-53 的快路）。可省：组合根把发布模块的 onMerged 接进来，在合入的记账事务提交之后调，不等待；回调抛错只记日志，合入照样成功（同 A-55 的口径）。不接时靠发布模块探测的每一轮顺带看。 */
  onMerged?: (input: { projectId: string; commit: string }) => void;
  /** 代理进程怎么拉起（A-27 的验收缝）。缺省 child_process.spawn；测试换桩。 */
  launcher?: ProcessLauncher;
  /** 说会话的检出怎么抽（A-15）。缺省 git archive + tar。 */
  extractWorkspace?: WorkspaceExtractor;
  /** 定时器。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  /** 日志。底层原因连同请求号写在这里，不回给调用方（规格 A-06）。 */
  log?: SessionsLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedDeps extends SessionsDeps {
  repo: SessionsRepo;
  chatQuota: number;
  sandboxQuota: number;
  inspect: Inspection;
  launcher: ProcessLauncher;
  extractWorkspace: WorkspaceExtractor;
  timers: Timers;
  log: SessionsLog;
  now: () => Date;
}

/** 模块的上下文：拨好缺省值的依赖加发事件的那一句。 */
export interface SessionsContext {
  deps: ResolvedDeps;
  now(): Date;
  /**
   * 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 A-69）。
   * payload 先过 events.ts 的形状：多一个键、少一个键，都当场抛，不让正文、路径、凭据混出去（A-68）。
   */
  emit(
    /** 事务里的写入用同一个事务；单独发的事件给 undefined（后台的状态变化、对账那些）。 */
    tx: Tx | undefined,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /** 合入成功那一刻叫一声发布模块（同 onMerged，2026-11-30 第二波）。挂在上下文上、不另起文件：合入那一段（merge.ts）贴着铁律 8 的上限，只放得下一行调用。 */
  notifyMerged(projectId: string, commit: string, traceId: string | undefined): void;
}

/**
 * 发事件之前先过形状（工程、身份模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 A-68 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

/**
 * 事务外追加一条轨迹：appendEntry 要在事务里跑（序号的 UPDATE+INSERT 必须一起成一起败，A-33），
 * 事务外的调用点（系统条目、对账）用它开一个小事务。
 */
export async function appendStandaloneEntry(
  deps: ResolvedDeps,
  sessionId: string,
  entry: AppendEntryInput,
): Promise<EntryRow> {
  return deps.db.transaction((tx) => deps.repo.appendEntry(tx, sessionId, entry));
}

export function createSessionsContext(deps: ResolvedDeps): SessionsContext {
  return {
    deps,
    now: deps.now,
    async emit(tx: Tx | undefined, type, subject, payload, traceId) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(
          `事件 ${type} 的 payload 不合形状：${JSON.stringify(Object.keys(payload as object))}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "sessions",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    notifyMerged(projectId, commit, traceId) {
      if (deps.onMerged === undefined) return;
      try {
        deps.onMerged({ projectId, commit });
      } catch (err: unknown) {
        deps.log.error({ err, projectId, requestId: traceId }, "合入的回调没有跑完");
      }
    },
  };
}

/**
 * 在库里的助手里找一个（2026-12-02 T-0067 起清单来自库）；找不到回 undefined（调用方决定回 400 还是 409）。
 * 没点名用默认的那条；一条默认都没有时退回创建时间最早的一条（种子的第一条是默认，首启语义不变）。
 */
export function findAssistant(
  assistants: readonly AssistantRecord[],
  id: string | undefined,
): AssistantRecord | undefined {
  if (id !== undefined && id !== "") return assistants.find((assistant) => assistant.id === id);
  return assistants.find((assistant) => assistant.isDefault) ?? assistants[0];
}

/**
 * 超过 32000 个码点只存前 32000 个并打标记（规格 A-35）。代理交出的文本原样落库（A-34 一字不差），
 * 截断是唯一的例外，且必须带标记。
 */
export function truncateForEntry(text: string): { text: string; truncated: boolean } {
  if (codepoints(text) <= ENTRY_MAX_CODEPOINTS) return { text, truncated: false };
  return { text: [...text].slice(0, ENTRY_MAX_CODEPOINTS).join(""), truncated: true };
}
