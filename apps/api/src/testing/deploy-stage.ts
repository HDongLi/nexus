import type { Db } from "@nexus/db";
import { createFakeDataServer, type FakeDataServer } from "@nexus/data-map";
import type {
  DeployDeps,
  DeployRepo,
  FakeFiles,
  FakeScriptEntry,
  FakeServerExecutor,
} from "@nexus/deploy";
import { createFakeServerExecutor } from "@nexus/deploy";
import type { EraseRepository, GitRunner, ProjectDeletionChecks } from "@nexus/projects";
import type { Connection, Executor } from "@nexus/servers";
import { createFakeExecutor, type FakeExecutor } from "@nexus/servers";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ComposeInput } from "../compose.ts";
import {
  boot,
  call,
  clock,
  type CallOptions,
  type Clock,
  type Reply,
  type TestApp,
} from "./kit.ts";
import { createdId, create as createProjectCall, git, signIn } from "./projects.ts";
import { queueTimers, type QueueTimers } from "./queue-stage.ts";
import { TEST_IDENTITY } from "./sandboxes.ts";

/**
 * 发布集成测试的公用件（2026-11-30，T-0052）：假执行器套假服务器、由应用的时钟驱动的假定时器、十二条路由的小抄、
 * 一个带部署声明的工程（真 git 裸仓，文件用系统的 git 推上默认分支）。三张表与 deploy 事件的直读在 deploy-tables.ts。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 * 等条件用 whenIdle 加拨表（设计 06b「验证」），不睡固定时长。
 */

// ---- 路由小抄 ----

export const DEPLOY = {
  bindings: "/api/v1/bindings",
  binding: (id: string): string => `/api/v1/bindings/${id}`,
  disable: (id: string): string => `/api/v1/bindings/${id}/disable`,
  enable: (id: string): string => `/api/v1/bindings/${id}/enable`,
  preflight: (id: string): string => `/api/v1/bindings/${id}/releases/preflight`,
  release: (id: string): string => `/api/v1/bindings/${id}/releases`,
  rollback: (id: string): string => `/api/v1/bindings/${id}/rollback`,
  releases: "/api/v1/releases",
  detail: (id: string): string => `/api/v1/releases/${id}`,
  log: (id: string): string => `/api/v1/releases/${id}/log`,
} as const;

export const SERVERS = {
  list: "/api/v1/servers",
  settings: (id: string): string => `/api/v1/servers/${id}/settings`,
} as const;
export const PROJECTS = { list: "/api/v1/projects" } as const;

/** 请求只带页面开发服务器的 Host（同 kit 的 call）。 */
export const HOST = { host: "127.0.0.1:4261" } as const;

/** 一台像样的服务器的连接档案和应用根目录（设计 06b 的例子）。 */
export const PROFILE = { user: "deploy", host: "10.0.0.1", port: 22 } as const;
export const APP_ROOT = "/srv/apps";

/** 一份部署声明（设计 06b「部署声明」的例子）：不带构建、不带迁移；extra 并进去改写。 */
export function declaration(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    start: "node dist/main.js",
    port: 8080,
    healthPath: "/api/health",
    ...extra,
  });
}

// ---- 现场 ----

/** 登好的一个人：编号、cookie，和以这个人的身份打发布路由的短命令（方法名就是路由表里 operationId 的意思）。 */
export interface Person {
  id: string;
  cookie: string;
  /** 绑定清单；query 是查询串（比如 "?serverId=…"）。 */
  listBindings(query?: string): Promise<Reply>;
  /** 把工程绑到服务器。 */
  bind(projectId: string, serverId: string, requestId?: string): Promise<Reply>;
  /** 改自动发布开关。 */
  autoRelease(bindingId: string, value: boolean, requestId?: string): Promise<Reply>;
  disable(bindingId: string): Promise<Reply>;
  enable(bindingId: string): Promise<Reply>;
  remove(bindingId: string): Promise<Reply>;
  /** 预检；mode 缺省是 release。 */
  preflight(bindingId: string, mode?: "release" | "rollback"): Promise<Reply>;
  /** 发起发布。 */
  release(bindingId: string, requestId?: string): Promise<Reply>;
  /** 一键回退。 */
  rollback(bindingId: string): Promise<Reply>;
  /** 发布记录清单；query 是查询串。 */
  releases(query?: string): Promise<Reply>;
  /** 读一条发布记录（带七步）。 */
  detail(releaseId: string): Promise<Reply>;
  /** 读发布日志。 */
  log(releaseId: string, after?: number): Promise<Reply>;
  /** 登记一台服务器（只带名字），回它的编号。 */
  registerServer(name: string): Promise<string>;
  /** 登记一台并配上连接档案和应用根目录，回它的编号。 */
  server(
    name: string,
    options?: Partial<{ connection: Connection | null; appRoot: string }>,
  ): Promise<string>;
  /** 新建一个工程（真 git 裸仓），回它的编号。 */
  newProject(slugPrefix: string): Promise<string>;
  /** 别的形状：别的模块的路由、带 Origin 或别的请求头。cookie 自动带上。 */
  request(path: string, options?: Omit<CallOptions, "cookie">): Promise<Reply>;
}

export interface DeployStageOptions {
  /** 配置项 DATA_DIR：中转包、原始输出的日志落在这里。缺省一个临时目录。 */
  dataDir?: string;
  /** 配置项 PROJECTS_ROOT。缺省一个临时目录。 */
  projectsRoot?: string;
  /** 给了就「落真目录」（设计 06b 第 3 样）。 */
  files?: FakeFiles;
  /**
   * 沿用一个已有的假服务器（设计 06b 第 2 样）：线上状态住在它里面，平台重启之后服务器上还是原来那副样子——
   * 启动对账的用例靠它（规格 RL-52）。不给就新建一个。
   */
  fake?: FakeServerExecutor;
  /** 假服务器每次执行命令之前重读的编排文件。 */
  scriptFile?: string;
  /** 假服务器的编排表。 */
  script?: FakeScriptEntry[];
  /** 发布模块的执行器。缺省是假服务器套着假执行器；给了就整个换掉（计数的桩、没配钥匙的真件）。 */
  executor?: Executor;
  /** 发布模块的仓储：换成写入之后故意抛错的（规格 RL-62）。 */
  repo?: DeployRepo;
  /** 时长的替换。 */
  tuning?: DeployDeps["tuning"];
  /** 工程模块的 git 执行器（发布模块跟着用同一个）：会数的桩、失败桩。 */
  git?: GitRunner;
  /** 删除前要问的三句（规格 P-42「把检查换成恒回『没有』的桩」）：不传就是生产接线的那三句。 */
  deletionChecks?: ProjectDeletionChecks;
  /** 删仓库目录那一步的桩（规格 P-43）。 */
  erase?: EraseRepository;
  /** 会话模块的可替换件（合入的回调换成记数的桩）。 */
  sessions?: ComposeInput["sessions"];
  /** 服务器模块的可替换件（可见性桩）。发布模块的执行器缺省套在它的执行器外面。 */
  servers?: ComposeInput["servers"];
  /** 会话模块要用的助手（走真合入那条路的用例给假助手）。 */
  assistants?: ComposeInput["seedAssistants"];
  /** 给了就把队列的定时器也接到现场的假队列上、时长换成给的：走真派发的用例要它（deploy-queue）。 */
  queueTuning?: NonNullable<ComposeInput["queue"]>["tuning"];
  /** 数据地图模块的可替换件（2026-12-04 T-0097）：给了原样传；执行器不给是数据服务器套着假执行器；定时器恒是现场的假队列（给了也盖掉）。 */
  dataMap?: ComposeInput["dataMap"];
  /** 发成那一刻的回调（2026-12-04 T-0097）：换成记数的、抛错的桩；null 是不接。缺省接到数据地图的「发成即量」。 */
  onReleaseSucceeded?: NonNullable<ComposeInput["deploy"]>["onReleaseSucceeded"];
}

export interface DeployStage {
  app: TestApp;
  db: Db;
  /** 假服务器：线上状态、收到的命令、编排表。 */
  fake: FakeServerExecutor;
  /** 数据服务器（2026-12-04 T-0097）：每个落点的路径长什么样、发布目录顶层有什么；数据地图的两支脚本收到的命令记在它这里。 */
  dataFake: FakeDataServer;
  /** 服务器模块的假执行器（验活、验证连接走的那个）。 */
  base: FakeExecutor;
  clock: Clock;
  timers: QueueTimers;
  dataDir: string;
  projectsRoot: string;
  /** 甲、乙、丙（不在任何组里）和管理员 chief，各带一份登录。 */
  alice: Person;
  bob: Person;
  carol: Person;
  chief: Person;
  /** 找一个账号（不在就建）并登录。 */
  person(username: string, isAdmin?: boolean): Promise<Person>;
  /** 等在途的发布都收场（不等探测的定时器）。 */
  settled(): Promise<void>;
  /** 直接连跑一轮探测，再等它发起的发布收场。 */
  runRound(): Promise<void>;
  /** 拨表、把到点的定时器放掉，等探测和发布都收场。 */
  advance(ms: number): Promise<void>;
  /** 把一份文件推上一个工程的默认分支（克隆裸仓、写文件、提交、推回），回新的提交号；remove 是这次提交里删掉的文件。 */
  pushFiles(
    projectId: string,
    files: Record<string, string>,
    remove?: readonly string[],
  ): Promise<string>;
  /** 默认分支此刻的提交号（直接问裸仓）。 */
  headOf(projectId: string): Promise<string>;
  /** 收掉这个应用的发布模块、服务器模块、队列和会话；用完的现场都要调，不留后台进程。 */
  stop(): Promise<void>;
  /** 收掉应用并删掉自己建的两个临时目录。 */
  close(): Promise<void>;
}

/**
 * 装一个带发布模块的应用：假执行器套假服务器、假定时器，照启动时那份接线。
 * 账号在库里找得到就沿用（会话也在库里）：同一个文件里装好几个应用不必反复算口令散列。
 */
export async function stageDeploy(db: Db, options: DeployStageOptions = {}): Promise<DeployStage> {
  const time = clock();
  const timers = queueTimers(time);
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "nexus-deploy-data-")));
  const projectsRoot =
    options.projectsRoot ?? (await mkdtemp(join(tmpdir(), "nexus-deploy-projects-")));
  const base = createFakeExecutor({ now: time.now, timers });
  const fake =
    options.fake ??
    createFakeServerExecutor({
      base: base.executor,
      now: time.now,
      timers,
      ...(options.files === undefined ? {} : { files: options.files }),
      ...(options.scriptFile === undefined ? {} : { scriptFile: options.scriptFile }),
      ...(options.script === undefined ? {} : { script: options.script }),
    });
  // 数据服务器套在同一个假执行器外面（2026-12-04 T-0097）：数据地图的两支脚本归它演，认不出的交给底下的假执行器。
  const dataFake = createFakeDataServer({ base: base.executor, now: time.now, timers });
  const app = await boot({
    db,
    clock: time,
    dataDir,
    projectsRoot,
    ...(options.git === undefined &&
    options.deletionChecks === undefined &&
    options.erase === undefined
      ? {}
      : {
          projects: {
            ...(options.git === undefined ? {} : { git: options.git }),
            ...(options.deletionChecks === undefined
              ? {}
              : { deletionChecks: options.deletionChecks }),
            ...(options.erase === undefined ? {} : { erase: options.erase }),
          },
        }),
    ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    ...(options.servers === undefined ? {} : { servers: options.servers }),
    ...(options.assistants === undefined ? {} : { assistants: options.assistants }),
    ...(options.queueTuning === undefined
      ? {}
      : { queue: { timers, tuning: options.queueTuning } }),
    deploy: {
      executor: options.executor ?? fake.executor,
      timers,
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.tuning === undefined ? {} : { tuning: options.tuning }),
      ...(options.onReleaseSucceeded === undefined
        ? {}
        : { onReleaseSucceeded: options.onReleaseSucceeded }),
    },
    // 后写的盖掉先写的：定时器恒是现场的假队列，不认给的。
    dataMap: {
      ...options.dataMap,
      executor: options.dataMap?.executor ?? dataFake.executor,
      timers,
    },
  });
  const person = async (username: string, isAdmin = false): Promise<Person> => {
    const session = await signIn(db, app.app, username, isAdmin);
    const send = (path: string, init: CallOptions = {}): Promise<Reply> =>
      call(app.app, path, { ...init, cookie: session.cookie });
    const mutation = (
      method: string,
      path: string,
      body?: unknown,
      requestId?: string,
    ): Promise<Reply> =>
      send(path, {
        method,
        ...(body === undefined ? {} : { body }),
        ...(requestId === undefined ? {} : { requestId }),
      });
    const server = async (
      name: string,
      settings?: Partial<{ connection: Connection | null; appRoot: string }>,
    ): Promise<string> => {
      const registered = await mutation("POST", SERVERS.list, { name });
      if (registered.status !== 201) {
        throw new Error(
          `登记没有回 201：${String(registered.status)} ${JSON.stringify(registered.body)}`,
        );
      }
      const id = (registered.body as { server: { id: string } }).server.id;
      if (settings !== undefined) {
        const set = await mutation("PUT", SERVERS.settings(id), {
          connection: settings.connection === undefined ? PROFILE : settings.connection,
          appRoot: settings.appRoot ?? APP_ROOT,
        });
        if (set.status !== 200) {
          throw new Error(`连接设置没有存上：${String(set.status)} ${JSON.stringify(set.body)}`);
        }
      }
      return id;
    };
    return {
      id: session.user.id,
      cookie: session.cookie,
      listBindings: (query = "") => send(`${DEPLOY.bindings}${query}`),
      bind: (projectId, serverId, requestId) =>
        mutation("POST", DEPLOY.bindings, { projectId, serverId }, requestId),
      autoRelease: (bindingId, value, requestId) =>
        mutation("PATCH", DEPLOY.binding(bindingId), { autoRelease: value }, requestId),
      disable: (bindingId) => mutation("POST", DEPLOY.disable(bindingId)),
      enable: (bindingId) => mutation("POST", DEPLOY.enable(bindingId)),
      remove: (bindingId) => mutation("DELETE", DEPLOY.binding(bindingId)),
      preflight: (bindingId, mode) =>
        send(`${DEPLOY.preflight(bindingId)}${mode === undefined ? "" : `?mode=${mode}`}`),
      release: (bindingId, requestId) =>
        mutation("POST", DEPLOY.release(bindingId), undefined, requestId),
      rollback: (bindingId) => mutation("POST", DEPLOY.rollback(bindingId)),
      releases: (query = "") => send(`${DEPLOY.releases}${query}`),
      detail: (releaseId) => send(DEPLOY.detail(releaseId)),
      log: (releaseId, after) =>
        send(`${DEPLOY.log(releaseId)}${after === undefined ? "" : `?after=${String(after)}`}`),
      registerServer: async (name) => {
        const registered = await mutation("POST", SERVERS.list, { name });
        if (registered.status !== 201) {
          throw new Error(
            `登记没有回 201：${String(registered.status)} ${JSON.stringify(registered.body)}`,
          );
        }
        return (registered.body as { server: { id: string } }).server.id;
      },
      server,
      newProject: async (slugPrefix) =>
        createdId(await createProjectCall(app.app, session.cookie, { slug: slugPrefix })),
      request: (path, init = {}) => send(path, init),
    };
  };
  const stage: DeployStage = {
    app,
    db,
    fake,
    dataFake,
    base,
    clock: time,
    timers,
    dataDir,
    projectsRoot,
    alice: await person("alice"),
    bob: await person("bob"),
    carol: await person("carol"),
    chief: await person("chief", true),
    person,
    settled: async () => {
      await app.deploy.runner.whenIdle();
      // 发成那一刻的回调是发布事务之外、不等待的：等它触发的「发成即量」也落地（2026-12-04 T-0097）。
      await app.dataMap.service.whenIdle();
    },
    async runRound() {
      await app.deploy.prober.runRound();
      await app.deploy.runner.whenIdle();
    },
    async advance(ms) {
      time.tick(ms);
      timers.fire();
      await app.deploy.prober.whenIdle();
      await app.deploy.runner.whenIdle();
      await app.dataMap.service.whenIdle();
    },
    async pushFiles(projectId, files, remove = []) {
      const tmp = await mkdtemp(join(tmpdir(), "nexus-deploy-main-"));
      try {
        await git(["clone", "-q", join(projectsRoot, `${projectId}.git`), "."], tmp);
        for (const [name, content] of Object.entries(files)) {
          const target = join(tmp, name);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content, "utf8");
        }
        if (remove.length > 0) await git(["rm", "-q", "--ignore-unmatch", ...remove], tmp);
        await git([...TEST_IDENTITY, "add", "-A"], tmp);
        await git([...TEST_IDENTITY, "commit", "-q", "-m", "测试推进默认分支"], tmp);
        await git(["push", "-q", "origin", "HEAD:main"], tmp);
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      }
      return stage.headOf(projectId);
    },
    headOf: (projectId) =>
      git(["rev-parse", "refs/heads/main"], join(projectsRoot, `${projectId}.git`)).then((out) =>
        out.trim(),
      ),
    async stop() {
      // 数据工单模块排在最前（同 shutdown.ts 的次序，2026-12-03 T-0089）：它的清扫那一只定时器也要清掉。
      await app.dataJobs.service.shutdown();
      await app.deploy.service.shutdown();
      await app.dataMap.service.shutdown();
      await app.servers.service.shutdown();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    },
    async close() {
      await stage.stop();
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(projectsRoot, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  return stage;
}
