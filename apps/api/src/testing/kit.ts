import { createDatabase, runMigrations, type DatabaseHandle, type Db } from "@nexus/db";
import {
  argon2PasswordHasher,
  createIdentityRepo,
  type NewUser,
  type UserRecord,
} from "@nexus/identity";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { pino, type Logger } from "pino";
import { composeApp, type ComposeInput, type Composed, type ProjectsOptions } from "../compose.ts";
import { migrationsFolder } from "../database.ts";
import { logSerializers } from "../http/log-serializers.ts";

/**
 * 集成测试的公用件：内存库加真迁移、照启动时一模一样的接线装出来的应用、可以拨的时钟，
 * 外加几个种数据和打请求的小工具。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

/** 开发时页面服务器的地址：页面在 4261，接口经它转给后端，所以请求的 Host 就是它。 */
export const PAGE_ORIGIN = "http://127.0.0.1:4261";
export const DAY_MS = 24 * 60 * 60 * 1000;
export const T0 = new Date("2026-11-27T00:00:00.000Z");

/**
 * 没指明仓库根目录时的落点：系统临时目录下一个按进程号命名的路径，不建出来。
 * 这些用例不建工程，工程模块在清单、详情、改之外也不碰这个目录；
 * 要建工程的用例自己指一个临时目录进来（testing/projects.ts）。
 */
const unusedProjectsRoot = join(tmpdir(), `nexus-api-tests-${String(process.pid)}`, "projects");
/** 工程文档总目录的落点（2026-12-03 T-0091）：同样不建出来，往里写的用例才由模块自己建。 */
const unusedProjectDocsRoot = join(
  tmpdir(),
  `nexus-api-tests-${String(process.pid)}`,
  "project-docs",
);

export interface Clock {
  now(): Date;
  tick(ms: number): void;
}

export function clock(start: Date = T0): Clock {
  const current = new Date(start.getTime());
  return {
    now: () => new Date(current.getTime()),
    tick: (ms) => {
      current.setTime(current.getTime() + ms);
    },
  };
}

export interface MemoryLog {
  log: Logger;
  /** 到此刻为止写下的每一行。 */
  entries(): Record<string, unknown>[];
}

export function memoryLog(): MemoryLog {
  const lines: string[] = [];
  // 序列化和 main.ts 的日志器同一份（写库的查询错不带参数，2026-12-03）：用例看到的日志行就是生产里会写下的那一行。
  const log = pino(
    { level: "debug", serializers: logSerializers },
    { write: (line: string) => void lines.push(line) },
  );
  return { log, entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

/**
 * 把应用的 warn/error 日志行摊开成一段话（pino 的级别：40 warn、50 error）。塞进断言的 message 里：
 * 用例红了 vitest 才打它出来——满载下的时敏假红（审查 D-02）当场就有「检出抽取失败还是未捕获异常」的现场，
 * 不用再靠重跑碰运气。
 */
export function dumpWarnings(app: TestApp): string {
  const lines = app.log
    .entries()
    .filter((entry) => entry.level === 40 || entry.level === 50)
    .map((entry) => JSON.stringify(entry));
  return lines.length === 0
    ? "（此时 warn/error 日志零行）"
    : `warn/error 日志：\n${lines.join("\n")}`;
}

/** 一个空的内存库，迁移已经跑完。调用方负责 close。 */
export async function createTestDatabase(): Promise<DatabaseHandle> {
  const database = await createDatabase({});
  await runMigrations(database, migrationsFolder);
  return database;
}

export type TestApp = Composed & { clock: Clock; log: MemoryLog };

/** 照启动时那份接线装一个应用：真迁移、真路由、真 cookie、真验证器。 */
export async function boot(options: {
  db: Db;
  clock?: Clock;
  log?: MemoryLog;
  publicOrigin?: string | undefined;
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
  /** 工程模块的可替换件：可见性判定、git 执行器、仓储、Git 端点的三样（执行器、定时器、两个上限）。 */
  projects?: ProjectsOptions;
  /** Git 端点的两个上限（配置项换算来的那份；工程模块的可替换件里给了 limits 就以它为准）。 */
  gitLimits?: ComposeInput["gitLimits"];
  /** 会话模块的可替换件：检查件、拉起器、检出抽取、仓储、定时器（规格 A-27、A-30 的验收缝）。 */
  sessions?: ComposeInput["sessions"];
  /** 队列模块的可替换件：仓储、定时器、时长与上限（规格 Q-45、Q-55 的验收缝）。 */
  queue?: ComposeInput["queue"];
  /** 配置项 DEPLOY_KEY_FILE：部署钥匙文件的位置（规格 RL-14）。不给就是平台没有部署钥匙。 */
  deployKeyFile?: string;
  /** 配置项 SERVERS_EXECUTOR：集成测试直接给执行器，通常用不着它。 */
  serversExecutor?: ComposeInput["serversExecutor"];
  /** 服务器模块的可替换件：执行器、仓储、定时器、可见性判定、组在不在、时长与上限（规格 RL-08、RL-09、RL-21、RL-62 的验收缝）。 */
  servers?: ComposeInput["servers"];
  /** 发布模块的可替换件：执行器、仓储、定时器、时长（规格 RL-27、RL-62 的验收缝）。 */
  deploy?: ComposeInput["deploy"];
  /** 配置项 INSPECTION_MODEL_CREDENTIAL：模型层的凭据（规格 IN-10）。 */
  inspectionModelCredential?: string | undefined;
  /** 安检模块的可替换件：仓储、定时器、时长与上限（规格 IN-12、IN-16、IN-27 的验收缝）。 */
  inspection?: ComposeInput["inspection"];
  /** 意见模块的可替换件：仓储、点赞的仓储、事实查询的桩、限频窗口（规格 FB-24、FB-25、FB-37 的验收缝）。 */
  feedback?: ComposeInput["feedback"];
  /** 配置项 PROJECT_DOCS_ROOT。缺省本进程临时目录下的 project-docs，不建出来；工程文档的用例指一个临时目录进来。 */
  projectDocsRoot?: string;
  /** 工程文档模块的可替换件：仓储、定时器、调参、可见性判定、文件系统那一层（规格 PD-42、PD-45 的验收缝）。 */
  projectDocs?: ComposeInput["projectDocs"];
}): Promise<TestApp> {
  const time = options.clock ?? clock();
  const memory = options.log ?? memoryLog();
  // 「换成这一份」：给了清单就先清后灌（2026-12-02 T-0067）。没给的不动表：别的用例各自种各自的。
  if (options.assistants !== undefined) await options.db.execute(sql`delete from assistants`);
  const composed = await composeApp({
    db: options.db,
    log: memory.log,
    version: "9.9.9",
    runtime: "vtest",
    publicOrigin: options.publicOrigin,
    passwordMinLength: options.passwordMinLength ?? 8,
    now: time.now,
    projectsRoot: options.projectsRoot ?? unusedProjectsRoot,
    dataDir: options.dataDir ?? unusedProjectsRoot,
    projectDocsRoot: options.projectDocsRoot ?? unusedProjectDocsRoot,
    ...(options.projectDocs === undefined ? {} : { projectDocs: options.projectDocs }),
    ...(options.assistants === undefined ? {} : { seedAssistants: options.assistants }),
    ...(options.chatQuota === undefined ? {} : { chatQuota: options.chatQuota }),
    ...(options.sandboxQuota === undefined ? {} : { sandboxQuota: options.sandboxQuota }),
    ...(options.apiBase === undefined ? {} : { apiBase: options.apiBase }),
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(options.projects === undefined ? {} : { projects: options.projects }),
    ...(options.gitLimits === undefined ? {} : { gitLimits: options.gitLimits }),
    ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    ...(options.probeTimeoutMs === undefined
      ? {}
      : { sessions: { ...options.sessions, probeTimeoutMs: options.probeTimeoutMs } }),
    ...(options.queue === undefined ? {} : { queue: options.queue }),
    ...(options.deployKeyFile === undefined ? {} : { deployKeyFile: options.deployKeyFile }),
    ...(options.serversExecutor === undefined ? {} : { serversExecutor: options.serversExecutor }),
    ...(options.servers === undefined ? {} : { servers: options.servers }),
    ...(options.deploy === undefined ? {} : { deploy: options.deploy }),
    ...(options.inspectionModelCredential === undefined
      ? {}
      : { inspectionModelCredential: options.inspectionModelCredential }),
    ...(options.inspection === undefined ? {} : { inspection: options.inspection }),
    ...(options.feedback === undefined ? {} : { feedback: options.feedback }),
  });
  return { ...composed, clock: time, log: memory };
}
type IdentityRepoInput = ComposeInput["repo"];

/** 直接往表里放一个账号，不走用例：要什么样的行就放什么样的行。 */
export async function seedUser(
  db: Db,
  input: {
    username: string;
    password?: string;
    /** 给了就原样存：没有口令给 null，旧系统的散列给十六进制串。 */
    passwordHash?: string | null;
    isAdmin?: boolean;
    disabledAt?: Date | null;
  },
): Promise<UserRecord> {
  const at = new Date();
  const row: NewUser = {
    id: randomUUID(),
    username: input.username,
    displayName: input.username,
    passwordHash:
      input.passwordHash !== undefined
        ? input.passwordHash
        : await argon2PasswordHasher.hash(input.password ?? "default-password"),
    isAdmin: input.isAdmin ?? false,
    disabledAt: input.disabledAt ?? null,
    passwordChangedAt: at,
    createdAt: at,
    updatedAt: at,
  };
  return createIdentityRepo().users.insert(db, row);
}

/**
 * 直接查表读出来的时间列是 Postgres 的文本（比如 2026-11-27 00:00:00+00），不是 Date。
 * 断言之前先转成 Date，免得每个用例各转一遍。
 */
type RawRow = Record<string, unknown>;
const toDate = (value: unknown): Date => new Date(value as string);
const toNullableDate = (value: unknown): Date | null => (value === null ? null : toDate(value));

export interface EventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
  occurred_at: Date;
}

export async function identityEvents(db: Db, type?: string): Promise<EventRow[]> {
  const condition: SQL[] = [sql`source = 'identity'`];
  if (type !== undefined) condition.push(sql`type = ${type}`);
  const rows = await db.execute(
    sql`select type, source, subject, payload, trace_id, occurred_at from events where ${sql.join(condition, sql` and `)} order by id`,
  );
  return (rows.rows as RawRow[]).map((row) => ({
    type: row.type as string,
    source: row.source as string,
    subject: (row.subject ?? null) as string | null,
    payload: row.payload as Record<string, unknown>,
    trace_id: (row.trace_id ?? null) as string | null,
    occurred_at: toDate(row.occurred_at),
  }));
}

export interface FailureRow {
  username: string;
  failure_count: number;
  window_started_at: Date;
  locked_until: Date | null;
}

export async function failureRows(db: Db): Promise<FailureRow[]> {
  const rows = await db.execute(
    sql`select username, failure_count, window_started_at, locked_until from identity_login_failures order by username`,
  );
  return (rows.rows as RawRow[]).map((row) => ({
    username: row.username as string,
    failure_count: row.failure_count as number,
    window_started_at: toDate(row.window_started_at),
    locked_until: toNullableDate(row.locked_until),
  }));
}

export interface SessionRow {
  token_hash: string;
  user_id: string;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
}

export async function sessionRows(db: Db): Promise<SessionRow[]> {
  const rows = await db.execute(
    sql`select token_hash, user_id, created_at, last_seen_at, expires_at from identity_sessions order by created_at, token_hash`,
  );
  return (rows.rows as RawRow[]).map((row) => ({
    token_hash: row.token_hash as string,
    user_id: row.user_id as string,
    created_at: toDate(row.created_at),
    last_seen_at: toDate(row.last_seen_at),
    expires_at: toDate(row.expires_at),
  }));
}

/** 把身份模块的表和它发的事件清空，下一个用例从干净的数据开始。 */
export async function clearIdentity(db: Db): Promise<void> {
  await db.execute(sql`delete from identity_sessions`);
  await db.execute(sql`delete from identity_login_failures`);
  await db.execute(sql`delete from identity_group_members`);
  await db.execute(sql`delete from identity_groups`);
  await db.execute(sql`delete from identity_users`);
  await db.execute(sql`delete from events where source = 'identity'`);
}

export async function userRows(db: Db): Promise<Array<Record<string, unknown>>> {
  const rows = await db.execute(sql`select * from identity_users order by username`);
  return rows.rows as Array<Record<string, unknown>>;
}

export interface CallOptions {
  method?: string;
  /** Cookie 头的值，比如 nexus_session=…。 */
  cookie?: string;
  headers?: Record<string, string>;
  /** 给了就当 JSON 发。 */
  body?: unknown;
  /** Origin 头的值；要试 `null` 就传字符串 "null"。 */
  origin?: string;
  requestId?: string;
}

export interface FailureBody {
  code: string;
  message: string;
  requestId: string;
  details?: Record<string, unknown>;
}

export interface Reply {
  status: number;
  headers: Headers;
  body: unknown;
  /** 失败时的正文。 */
  error: FailureBody | undefined;
  /** 全部 Set-Cookie，原样。 */
  setCookies: string[];
  requestId: string;
}

/**
 * 打一次接口。Host 一律带上页面开发服务器的地址：app.request() 造出来的请求没有 Host
 * （真服务里它由连接那一层加），而来源校验要拿它拼出请求自己的地址。
 */
export async function call(
  app: Composed["app"],
  path: string,
  options: CallOptions = {},
): Promise<Reply> {
  const headers: Record<string, string> = { host: new URL(PAGE_ORIGIN).host, ...options.headers };
  if (options.origin !== undefined) headers.origin = options.origin;
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  if (options.requestId !== undefined) headers["x-request-id"] = options.requestId;
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined) {
    headers["content-type"] ??= "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await app.request(path, init);
  const text = await res.text();
  const body = text === "" ? undefined : (JSON.parse(text) as unknown);
  const error = (body as { error?: FailureBody } | undefined)?.error;
  return {
    status: res.status,
    headers: res.headers,
    body,
    error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

/** 从 Set-Cookie 里取出「名字=值」那一段，当成下次要带的 Cookie 头。 */
export function cookieHeader(setCookie: string): string {
  return setCookie.split(";")[0]?.trim() ?? "";
}

export function cookieValue(setCookie: string): string {
  return cookieHeader(setCookie).split("=").slice(1).join("=");
}

/** 登录一次，回应当和可以直接带上的 Cookie 头。 */
export async function loginAs(
  app: Composed["app"],
  username: string,
  password: string,
  headers: Record<string, string> = {},
): Promise<Reply & { cookie: string }> {
  const reply = await call(app, AUTH.login, {
    method: "POST",
    body: { username, password },
    headers,
  });
  const first = reply.setCookies[0];
  return { ...reply, cookie: first === undefined ? "" : cookieHeader(first) };
}

export const AUTH = {
  me: "/api/v1/auth/me",
  login: "/api/v1/auth/login",
  logout: "/api/v1/auth/logout",
  password: "/api/v1/auth/password",
  info: "/api/v1/system/info",
  health: "/api/v1/system/health",
  doc: "/api/v1/doc",
} as const;
