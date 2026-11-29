import type {
  Connection,
  Executor,
  FakeExecutor,
  GroupExists,
  ServersRepo,
  TuningOverride,
  Visibility,
} from "@nexus/servers";
import { createFakeExecutor } from "@nexus/servers";
import type { Db } from "@nexus/db";
import { sql, type SQL } from "drizzle-orm";
import {
  boot,
  call,
  clock,
  type CallOptions,
  type Clock,
  type Reply,
  type TestApp,
} from "./kit.ts";
import { queueTimers, type QueueTimers } from "./queue-stage.ts";
import { signIn } from "./projects.ts";

/**
 * 服务器登记集成测试的公用件（2026-11-30，T-0049）：四个账号加管理员（三个普通账号：甲、乙、不在任何组里的丙）、
 * 假执行器、由应用的时钟驱动的假定时器、十条路由的小抄、三张表与 servers 事件的直读。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 * 验活的测试直接调 runRound()，定时器的行为用这里的假队列验（断言挂着的个数），不睡固定时长（设计 06a「验证」）。
 */

// ---- 路由小抄 ----

export const SERVERS = {
  list: "/api/v1/servers",
  member: (id: string): string => `/api/v1/servers/${id}`,
  settings: (id: string): string => `/api/v1/servers/${id}/settings`,
  verify: (id: string): string => `/api/v1/servers/${id}/verify`,
  groupServers: (groupId: string): string => `/api/v1/groups/${groupId}/servers`,
} as const;

/** 请求只带页面开发服务器的 Host（同 kit 的 call）。直接打 app.request 的用例要带上它。 */
export const HOST = { host: "127.0.0.1:4261" } as const;

// ---- 现场 ----

/**
 * 登好的一个人：编号、能直接带上的 cookie，和以这个人的身份打服务器路由的短命令。
 * 请求只带页面开发服务器的 Host（同 kit 的 call）。方法名就是路由表里的 operationId 的意思，一眼对得上。
 */
export interface Person {
  id: string;
  cookie: string;
  /** 清单。 */
  list(): Promise<Reply>;
  /** 登记。 */
  register(body: unknown, requestId?: string): Promise<Reply>;
  /** 读一台；看不见和不存在都是 404。 */
  member(serverId: string): Promise<Reply>;
  /** 改一台（名字、入口地址、头像字、备注）。 */
  patch(serverId: string, body: unknown, requestId?: string): Promise<Reply>;
  /** 移除一台。 */
  remove(serverId: string, requestId?: string): Promise<Reply>;
  /** 读一台的连接设置。 */
  settings(serverId: string): Promise<Reply>;
  /** 整体替换一台的连接设置。 */
  setSettings(serverId: string, body: unknown, requestId?: string): Promise<Reply>;
  /** 验证连接。 */
  verify(serverId: string, requestId?: string): Promise<Reply>;
  /** 读一个组看得见的服务器。 */
  groupServers(groupId: string): Promise<Reply>;
  /** 整体替换一个组看得见的服务器。 */
  claim(groupId: string, serverIds: string[], requestId?: string): Promise<Reply>;
  /** 别的形状：别的模块的路由、带 Origin 或别的请求头。cookie 自动带上。 */
  request(path: string, options?: Omit<CallOptions, "cookie">): Promise<Reply>;
}

export interface ServersStageOptions {
  /** 配置项 DEPLOY_KEY_FILE：钥匙文件的位置。给了它组合根才知道钥匙在哪（内容谁都不读）。 */
  deployKeyFile?: string;
  /** 配置项 DATA_DIR。 */
  dataDir?: string;
  /** 执行器。缺省是仓里的假执行器；给了 unconfigured 就是「平台没配钥匙」的那个真执行器。 */
  executor?: Executor;
  unconfigured?: boolean;
  tuning?: TuningOverride;
  /** 服务器的仓储：换成写入之后故意抛错的（规格 RL-62）。 */
  repo?: ServersRepo;
  /** 可见性判定换成桩（规格 RL-08、RL-15）。 */
  canSee?: Visibility;
  /** 「组在不在」换成桩（规格 RL-16）。 */
  groupExists?: GroupExists;
}

export interface ServersStage {
  app: TestApp;
  fake: FakeExecutor;
  clock: Clock;
  timers: QueueTimers;
  /** 甲、乙、丙（不在任何组里）和管理员 chief，各带一份登录。 */
  alice: Person;
  bob: Person;
  carol: Person;
  chief: Person;
  /** 找一个账号（不在就建）并登录。 */
  person(username: string, isAdmin?: boolean): Promise<Person>;
  /** 直接连跑一轮验活并等它跑完（测试不等定时器醒）。 */
  runRound(): Promise<void>;
  /** 拨表之后把到点的定时器放掉，再等在跑的那一轮结束。 */
  fire(): Promise<void>;
  /** 收掉这个应用的服务器模块、队列和会话（定时器、代理进程）；用完的现场都要调，不留后台进程。 */
  stop(): Promise<void>;
}

/**
 * 装一个带服务器模块的应用：假执行器、假定时器，照启动时那份接线。
 * 账号在库里找得到就沿用（会话也在库里）：同一个文件里装好几个应用不必反复算口令散列。
 */
export async function stageServers(
  db: Db,
  options: ServersStageOptions = {},
): Promise<ServersStage> {
  const time = clock();
  const timers = queueTimers(time);
  const fake = createFakeExecutor({ now: time.now, timers });
  const app = await boot({
    db,
    clock: time,
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.deployKeyFile === undefined ? {} : { deployKeyFile: options.deployKeyFile }),
    servers: {
      ...(options.executor === undefined && options.unconfigured === true
        ? {}
        : { executor: options.executor ?? fake.executor }),
      timers,
      ...(options.tuning === undefined ? {} : { tuning: options.tuning }),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.canSee === undefined ? {} : { canSee: options.canSee }),
      ...(options.groupExists === undefined ? {} : { groupExists: options.groupExists }),
    },
  });
  const person = async (username: string, isAdmin = false): Promise<Person> => {
    const session = await signIn(db, app.app, username, isAdmin);
    // 一条请求：cookie 自动带上；写请求才带方法、正文和请求号。
    const send = (path: string, options: CallOptions = {}): Promise<Reply> =>
      call(app.app, path, { ...options, cookie: session.cookie });
    const mutation = (
      method: string,
      path: string,
      body: unknown,
      requestId?: string,
    ): Promise<Reply> =>
      send(path, { method, body, ...(requestId === undefined ? {} : { requestId }) });
    return {
      id: session.user.id,
      cookie: session.cookie,
      list: () => send(SERVERS.list),
      register: (body, requestId) => mutation("POST", SERVERS.list, body, requestId),
      member: (serverId) => send(SERVERS.member(serverId)),
      patch: (serverId, body, requestId) =>
        mutation("PATCH", SERVERS.member(serverId), body, requestId),
      remove: (serverId, requestId) =>
        mutation("DELETE", SERVERS.member(serverId), undefined, requestId),
      settings: (serverId) => send(SERVERS.settings(serverId)),
      setSettings: (serverId, body, requestId) =>
        mutation("PUT", SERVERS.settings(serverId), body, requestId),
      verify: (serverId, requestId) =>
        mutation("POST", SERVERS.verify(serverId), undefined, requestId),
      groupServers: (groupId) => send(SERVERS.groupServers(groupId)),
      claim: (groupId, serverIds, requestId) =>
        mutation("PUT", SERVERS.groupServers(groupId), { serverIds }, requestId),
      request: (path, options = {}) => send(path, options),
    };
  };
  const stage: ServersStage = {
    app,
    fake,
    clock: time,
    timers,
    alice: await person("alice"),
    bob: await person("bob"),
    carol: await person("carol"),
    chief: await person("chief", true),
    person,
    runRound: () => app.servers.keepalive.runRound(),
    async fire() {
      timers.fire();
      await app.servers.keepalive.whenIdle();
    },
    async stop() {
      await app.servers.service.shutdown();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    },
  };
  return stage;
}

// ---- 请求 ----

/** 201 的回应里的服务器编号；不是就摊开说清楚。 */
export function registeredId(reply: Reply): string {
  const server = (reply.body as { server?: { id?: unknown } } | undefined)?.server;
  if (reply.status !== 201 || typeof server?.id !== "string") {
    throw new Error(`登记没有回 201：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return server.id;
}

/**
 * 自己一个应用的现场：每条用例各起各的，用完连定时器一起收（close）。
 * 同一个库里前后起几个应用时，上一条留下的配了档案的服务器会让这一条的定时器约上，用例之间先 clearServers。
 */
export async function soloServers(
  db: Db,
  options: ServersStageOptions = {},
): Promise<{ stage: ServersStage; close(): Promise<void> }> {
  const stage = await stageServers(db, options);
  return { stage, close: () => stage.stop() };
}

/** 以这个管理员的名义登记一台（只带名字），回它的编号。 */
export async function registered(admin: Person, name: string): Promise<string> {
  return registeredId(await admin.register({ name }));
}

/** 管理员登记一台并配上连接档案（应用根目录留空），回它的编号。 */
export async function profiled(
  stage: ServersStage,
  connection: Connection,
  name: string,
): Promise<string> {
  const id = await registered(stage.chief, name);
  const reply = await stage.chief.setSettings(id, { connection, appRoot: "" });
  if (reply.status !== 200) {
    throw new Error(`连接设置没有存上：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return id;
}

/**
 * 等一个条件在真时间里成立。请求从路由走到执行器要过好几个异步环节，让一轮空转（一个 setImmediate）
 * 并不够：等执行器真收到那一条再拨表，不然拨了表放不出任何定时器，用例要卡到 30 秒超时才红（2026-11-30 实弹）。
 */
export async function waitFor(
  what: string,
  probe: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!probe()) {
    if (performance.now() > deadline) throw new Error(`等不到「${what}」`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---- 直读表与事件 ----

/** servers 的一行（时间列转成 Date，同 kit 的口径）。 */
export interface ServerRow {
  id: string;
  name: string;
  base_url: string;
  avatar: string;
  note: string;
  reachability: string;
  reachability_checked_at: Date | null;
  last_reachable_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const toDate = (value: unknown): Date => new Date(value as string);
const toNullableDate = (value: unknown): Date | null => (value === null ? null : toDate(value));
const toRow = (row: Record<string, unknown>): ServerRow => ({
  id: row.id as string,
  name: row.name as string,
  base_url: row.base_url as string,
  avatar: row.avatar as string,
  note: row.note as string,
  reachability: row.reachability as string,
  reachability_checked_at: toNullableDate(row.reachability_checked_at),
  last_reachable_at: toNullableDate(row.last_reachable_at),
  created_at: toDate(row.created_at),
  updated_at: toDate(row.updated_at),
});

const SERVER_COLUMNS = sql`id, name, base_url, avatar, note, reachability, reachability_checked_at, last_reachable_at, created_at, updated_at`;

export async function serverRow(db: Db, id: string): Promise<ServerRow | undefined> {
  const rows = await db.execute(sql`select ${SERVER_COLUMNS} from servers where id = ${id}`);
  const raw = (rows.rows as Array<Record<string, unknown>>)[0];
  return raw === undefined ? undefined : toRow(raw);
}

/** 全部服务器，按名字升序（不分大小写）——和仓储同一个次序。 */
export async function serverRows(db: Db): Promise<ServerRow[]> {
  const rows = await db.execute(
    sql`select ${SERVER_COLUMNS} from servers order by lower(name), id`,
  );
  return (rows.rows as Array<Record<string, unknown>>).map(toRow);
}

export async function serverCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from servers`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** server_settings 的一行；没有行回 undefined（没配就是没有行）。 */
export interface SettingsRow {
  server_id: string;
  conn_user: string | null;
  conn_host: string | null;
  conn_port: number | null;
  app_root: string;
}

export async function settingsRow(db: Db, id: string): Promise<SettingsRow | undefined> {
  const rows = await db.execute(
    sql`select server_id, conn_user, conn_host, conn_port, app_root from server_settings where server_id = ${id}`,
  );
  return (rows.rows as unknown as SettingsRow[])[0];
}

export async function settingsCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from server_settings`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 直接查关系表：一个组看得见哪些服务器，按编号排（和仓储同一个次序）。 */
export async function groupServerRows(
  db: Db,
): Promise<Array<{ server_id: string; group_id: string }>> {
  const rows = await db.execute(
    sql`select server_id, group_id from group_servers order by group_id, server_id`,
  );
  return rows.rows as Array<{ server_id: string; group_id: string }>;
}

export interface ServersEventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

const eventColumns = sql`type, source, subject, payload, trace_id`;

/** 服务器模块发的事件，按写入的先后；可以按类型、按对象过滤。 */
export async function serversEvents(
  db: Db,
  type?: string,
  subject?: string,
): Promise<ServersEventRow[]> {
  const conditions: SQL[] = [sql`source = 'servers'`];
  if (type !== undefined) conditions.push(sql`type = ${type}`);
  if (subject !== undefined) conditions.push(sql`subject = ${subject}`);
  const rows = await db.execute(
    sql`select ${eventColumns} from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return rows.rows as unknown as ServersEventRow[];
}

export async function eventCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 清掉服务器模块的三张表和它发的事件。要先于 clearGroups、clearIdentity（关系表引用着组）。 */
export async function clearServers(db: Db): Promise<void> {
  await db.execute(sql`delete from group_servers`);
  await db.execute(sql`delete from server_settings`);
  await db.execute(sql`delete from servers`);
  await db.execute(sql`delete from events where source = 'servers'`);
}
