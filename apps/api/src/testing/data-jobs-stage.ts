import type { DataJobsRepo, DataJobsTuning, FakeHandoff } from "@nexus/data-jobs";
import {
  createFakeHandoffExecutor,
  createProjectServer,
  DEFAULT_TUNING,
  underRoot,
} from "@nexus/data-jobs";
import type { Db } from "@nexus/db";
import type { Visibility } from "@nexus/projects";
import type { Connection, Executor } from "@nexus/servers";
import { createFakeExecutor, type FakeExecutor } from "@nexus/servers";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { ComposeInput, ProjectsOptions } from "../compose.ts";
import { createPerson, type Person } from "./data-jobs-http.ts";
import { jobRows } from "./data-jobs-read.ts";
import { boot, call, clock, type Clock, type TestApp } from "./kit.ts";
import { queueTimers, type QueueTimers } from "./queue-stage.ts";
import { seedProject } from "./projects.ts";
import { SERVERS } from "./servers-stage.ts";

// 打两族路由的小抄在 data-jobs-http.ts、直读两张表和直写造现场的小抄在 data-jobs-read.ts（这个文件不超 400 行拆出去的）；从这里也拿得到。
export * from "./data-jobs-http.ts";
export * from "./data-jobs-read.ts";

/**
 * 数据工单集成测试的公用件（2026-12-03，T-0089；设计 09「验证」）：现场（甲、乙、丙、管理员各带登录，一个工程和组，
 * 假执行器套假的交接执行器，参考工程起在回环的临时端口上，假定时器，两族路由的小抄，直读两张表和事件）。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 * 等条件用拨表加 whenIdle，不睡固定时长；参考工程的挂起用注入的定时器计时，拨到时限就收。
 */

// ---- 路由小抄 ----

export const JOBS = {
  list: (projectId: string): string => `/api/v1/projects/${projectId}/data-jobs`,
  job: (id: string): string => `/api/v1/data-jobs/${id}`,
  download: (id: string): string => `/api/v1/data-jobs/${id}/download`,
  cancel: (id: string): string => `/api/v1/data-jobs/${id}/cancel`,
  retry: (id: string): string => `/api/v1/data-jobs/${id}/retry`,
} as const;

export const PROFILE = { user: "deploy", host: "10.0.0.1", port: 22 } as const;
export const APP_ROOT = "/srv/apps";
export const SLUG = "demo-app";

export interface DataJobsStageOptions {
  dataDir?: string;
  projectsRoot?: string;
  /** 数据工单模块的执行器。缺省是假的交接执行器套着假执行器。 */
  executor?: Executor;
  repo?: DataJobsRepo;
  tuning?: Partial<DataJobsTuning>;
  /** 工程模块的可见性判定换成桩（规格 DJ-59）。 */
  canSee?: Visibility;
  /** 沿用上一个现场的参考工程（启动对账的用例：同一个库上再装一个应用，发成声明里的端口不变；close 不关它）。 */
  project?: Awaited<ReturnType<typeof createProjectServer>>;
  /** 暂存根（配置项 DATA_JOBS_ROOT）。沿用上一个现场的（重启之后暂存盘还是那一块；close 只删自己建的临时目录）。 */
  stagingRoot?: string;
}

export interface DataJobsStage {
  app: TestApp;
  db: Db;
  clock: Clock;
  /** 数据工单模块那一只假定时器队列：断言「定时器队列空」只看它。 */
  timers: QueueTimers;
  /** 别的模块（队列、发布、服务器）的定时器另放一只，拨表时一起放。 */
  others: QueueTimers;
  project: Awaited<ReturnType<typeof createProjectServer>>;
  fake: FakeHandoff;
  base: FakeExecutor;
  dataDir: string;
  stagingRoot: string;
  handoffRoot: string;
  projectsRoot: string;
  projectId: string;
  groupName: string;
  groupId: string;
  alice: Person;
  bob: Person;
  carol: Person;
  chief: Person;
  person(username: string, isAdmin?: boolean): Promise<Person>;
  /** 管理员登记一台并配上连接档案和应用根目录，回服务器编号。 */
  server(name: string, connection?: Connection): Promise<string>;
  /** 直写一条「发成过」的绑定（规格 DJ-46）：启用中、带发成的提交和声明里的端口。回绑定编号。 */
  deployed(projectId: string, serverId: string, port: number, at?: Date): Promise<string>;
  /** 只把数据工单的定时器放到点，不等（挂住的调用用例用它起拍，再 waitFor 参考工程被调）。 */
  fire(): number;
  /** 把数据工单的定时器放到点，等一拍和在途的工单跑完（参考工程回得快时一拍就从头到尾）。 */
  tick(): Promise<void>;
  /** 拨表、把到点的定时器放掉，等一拍、清扫和在途的工单跑完。 */
  advance(ms: number): Promise<void>;
  /** 等在途的工单收场。 */
  settle(): Promise<void>;
  /**
   * 一直拨到没有排队和在跑的工单（至多 30 拍）：用例之间别把在途的工单留给下一条——派工是按序号领的，
   * 上一条留下的排队会在下一条的第一拍被派出，下一条数的「参考工程被调了几次」就不准了（2026-12-03 实弹）。
   * 参考工程挂着不放的用例要先放开再调它。
   */
  drain(): Promise<void>;
  /** 收掉这个应用的数据工单、发布、服务器、队列和会话（参考工程不关、临时目录不删）：同一个库上还要再装一个应用的用例用它。 */
  stop(): Promise<void>;
  /** 收掉应用、关参考工程（沿用的那个不关）、删自己建的临时目录（数据目录、工程仓库根）：用完的现场都要调。 */
  close(): Promise<void>;
}

export async function stageDataJobs(
  db: Db,
  options: DataJobsStageOptions = {},
): Promise<DataJobsStage> {
  const time = clock();
  const timers = queueTimers(time);
  const others = queueTimers(time);
  const tickMs = options.tuning?.tickMs ?? DEFAULT_TUNING.tickMs;
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "nexus-datajobs-data-")));
  const projectsRoot =
    options.projectsRoot ?? (await mkdtemp(join(tmpdir(), "nexus-datajobs-projects-")));
  const stagingRoot = options.stagingRoot ?? join(dataDir, "data-jobs");
  const handoffRoot = join(dataDir, "fake-handoff");
  const project =
    options.project ?? (await createProjectServer({ resolvePath: underRoot(handoffRoot) }));
  const base = createFakeExecutor({ now: time.now, timers: others });
  const fake = createFakeHandoffExecutor({
    base: options.executor ?? base.executor,
    stagingRoot,
    handoffRoot,
    now: time.now,
    timers,
  });
  const projectsOptions: ProjectsOptions = {};
  if (options.canSee !== undefined) projectsOptions.canSee = options.canSee;
  const dataJobs: NonNullable<ComposeInput["dataJobs"]> = {
    executor: fake.executor,
    timers,
    stagingRoot,
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(options.tuning === undefined ? {} : { tuning: options.tuning }),
  };
  const app = await boot({
    db,
    clock: time,
    dataDir,
    projectsRoot,
    ...(options.canSee === undefined ? {} : { projects: projectsOptions }),
    queue: { timers: others },
    servers: { executor: base.executor, timers: others },
    deploy: { executor: fake.executor, timers: others },
    dataJobs,
  });
  // 组合根启动时叫醒的一拍（对账之后）：先放掉，之后的每一拍都由用例决定。
  await app.dataJobs.service.whenIdle();

  const person = (username: string, isAdmin = false): Promise<Person> =>
    createPerson(db, app.app, username, isAdmin);

  // 同一个库上可以再装一个应用（比如把可见性判定换成桩）：组名带一段随机后缀，工程按短名认已有的那条，不重建（短名有唯一索引）。
  const groupId = randomUUID();
  const groupName = `datajobs-team-${randomUUID().slice(0, 8)}`;
  await db.execute(
    sql`insert into identity_groups (id, name, created_at, updated_at) values (${groupId}, ${groupName}, ${time.now().toISOString()}, ${time.now().toISOString()})`,
  );
  const alice = await person("alice");
  const existing = await db.execute(sql`select id from projects where slug = ${SLUG}`);
  const projectId = ((existing.rows as Array<{ id: string }>)[0] ?? undefined)?.id;
  const seeded = {
    id:
      projectId ?? (await seedProject(db, { slug: SLUG, createdById: alice.id }, projectsRoot)).id,
  };
  await db.execute(
    sql`insert into project_groups (project_id, group_id) values (${seeded.id}, ${groupId})`,
  );
  const bob = await person("bob");
  await db.execute(
    sql`insert into identity_group_members (group_id, user_id) values (${groupId}, ${bob.id})`,
  );

  let serial = 0;
  let stopped = false;
  const stage: DataJobsStage = {
    app,
    db,
    clock: time,
    timers,
    others,
    project,
    fake,
    base,
    dataDir,
    stagingRoot,
    handoffRoot,
    projectsRoot,
    projectId: seeded.id,
    /** 一个带随机后缀的组名（同一个库上装两个应用时不撞唯一索引）。 */
    groupName,
    groupId,
    alice,
    bob,
    carol: await person("carol"),
    chief: await person("chief", true),
    person,
    async server(name, connection = PROFILE) {
      const registered = await call(app.app, SERVERS.list, {
        method: "POST",
        cookie: this.chief.cookie,
        body: { name },
      });
      const id = (registered.body as { server: { id: string } }).server.id;
      await call(app.app, SERVERS.settings(id), {
        method: "PUT",
        cookie: this.chief.cookie,
        body: { connection, appRoot: APP_ROOT },
      });
      return id;
    },
    async deployed(projectId, serverId, port, at = new Date(time.now().getTime() + (serial += 1))) {
      // 不给时刻就是「现在再加一毫秒」：同一拍里连着造几条绑定，发成时刻也有确定的先后。
      const id = randomUUID();
      await db.execute(
        sql`insert into deploy_bindings (id, project_id, server_id, enabled, deployed_commit, deployed_at, deployed_declaration, created_at, updated_at) values (${id}, ${projectId}, ${serverId}, true, ${"a".repeat(40)}, ${at.toISOString()}, ${JSON.stringify({ start: "node dist/main.js", port, healthPath: "/api/health" })}, ${at.toISOString()}, ${at.toISOString()})`,
      );
      return id;
    },
    fire: () => timers.fire(),
    async tick() {
      timers.fire();
      await app.dataJobs.service.whenIdle();
    },
    async advance(ms) {
      time.tick(ms);
      timers.fire();
      others.fire();
      await app.dataJobs.service.whenIdle();
    },
    settle: () => app.dataJobs.handoff.whenIdle(),
    async drain() {
      // 一拍跑完还有排队的，下一拍约在一拍之后：每轮把表拨过一拍再放。
      for (let round = 0; round < 30; round += 1) {
        time.tick(tickMs);
        timers.fire();
        others.fire();
        await app.dataJobs.service.whenIdle();
        const open = (await jobRows(db)).filter(
          (row) => row.status === "queued" || row.status === "running",
        );
        if (open.length === 0) return;
      }
      throw new Error("拨了 30 拍还有排队或在跑的工单");
    },
    async stop() {
      // 收一次就够：用例里先手工关停（验关停的行为）、afterAll 的 close 再来一次是常有的事。
      if (stopped) return;
      stopped = true;
      await app.dataJobs.service.shutdown();
      await app.deploy.service.shutdown();
      await app.servers.service.shutdown();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    },
    async close() {
      await stage.stop();
      if (options.project === undefined) await project.close();
      // 自己建的临时目录都删掉：数据目录，和工程仓库根（2026-12-03 审查观察 (j)：原先只删前者，每跑一条留一个空目录）。
      // 别人递进来的目录（projectsRoot 选项）不动。
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
      if (options.projectsRoot === undefined)
        await rm(projectsRoot, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  return stage;
}
