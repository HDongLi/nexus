import type { Db } from "@nexus/db";
import { startFakeModelLayer, type FakeModelLayer, type FakeModelOptions } from "@nexus/inspection";
import { createFakeClockTimers, type FakeClock, type FakeTimers } from "@nexus/timers";
import { sql, type SQL } from "drizzle-orm";
import type { ComposeInput } from "../compose.ts";
import { boot, loginAs, seedUser, type Reply, type TestApp } from "./kit.ts";
import type { ProcessLauncher } from "@nexus/sessions";
import { PassThrough } from "node:stream";

/**
 * 一请就退的拉起器桩：不起真进程，永不就绪、永不自己退出，但请退时按「进程退出了」收场（退出码 0）。
 * 安检的用例只关心发消息、入队、回执和轨迹，不需要真进程；会话模块关停时不用等 10 秒的强杀宽限
 * （`testing/sessions.ts` 的 hangingLauncher 请退后要等宽限到点强杀才落定，每个现场 10 秒）。
 */
export function exitingLauncher(): ProcessLauncher {
  let count = 0;
  return () => {
    count += 1;
    const exits: Array<(code: number | null) => void> = [];
    return {
      pid: 4_100_000 + count,
      stdout: new PassThrough(),
      stderr: null,
      writeLine() {},
      onExit(callback) {
        exits.push(callback);
      },
      requestExit() {
        for (const callback of exits.splice(0)) callback(0);
      },
      async forceKill() {
        for (const callback of exits.splice(0)) callback(137);
      },
    };
  };
}
import { SESSIONS, TEST_ASSISTANTS, capturingLauncher, projectFor } from "./sessions.ts";

/**
 * 安检集成测试的公用件（设计 12「验证」，2026-12-03 T-0095）：现场（假模型层、假定时器、路由小抄、管理员和非管理员各一份登录）、
 * 直读配置表和事件。只有集成测试（*.integration.test.ts）会 import 它。
 *
 * 测试怎么不踩前几片的坑：等条件用拨表加 whenIdle()，不睡固定时长；假模型层的挂起等 release()；
 * 断言失败时摊开 warn 和 error（kit 的 dumpWarnings）。
 */

/** 一个只在测试里出现的已知串，当「模型层的凭据」：任何响应、事件、日志里都不许出现（规格 IN-10）。 */
export const KNOWN_CREDENTIAL = "zq-inspection-known-credential-7c31e9";
export const ADMIN_USERNAME = "inspection-admin";
export const ADMIN_PASSWORD = "inspection-admin-pw";
export const MEMBER_PASSWORD = "inspection-member-pw";

/** 时钟的起点（应用、安检、会话共用同一个假时钟）。 */
export const START = new Date("2026-12-03T08:00:00.000Z");

export const I = {
  status: "/api/v1/inspection/status",
  config: "/api/v1/inspection/config",
  selftest: "/api/v1/inspection/selftest",
} as const;

export interface InspectionStage {
  app: TestApp;
  db: Db;
  clock: FakeClock;
  timers: FakeTimers;
  fake: FakeModelLayer;
  root: string;
  /** 每次拉起代理时抄下来的环境变量（会话凭据在里面；交回执的用例要从这里拿）。 */
  captured: Array<NodeJS.ProcessEnv>;
  /** 拨快 ms 毫秒（路上到点的定时器放掉），再等在途的探活和问答收场。 */
  advance(ms: number): Promise<void>;
  /** 收掉这个应用的安检、队列和会话（定时器、代理进程），关掉假模型层；用完的现场都要调，不留后台进程。 */
  stop(): Promise<void>;
}

export interface InspectionStageOptions {
  /** 假模型层的编排；不给就是「问答回 0.9」。 */
  fake?: FakeModelOptions;
  /** 配置项 INSPECTION_MODEL_CREDENTIAL。不给就是 KNOWN_CREDENTIAL；给了 false 就是没配。 */
  credential?: string | false;
  /** 安检模块的可替换件：仓储、时长与上限。定时器和时钟由这里给。 */
  inspection?: Omit<NonNullable<ComposeInput["inspection"]>, "timers">;
  /** 会话模块的可替换件：检查件桩、回调桩、拉起器。拉起器缺省是挂起的桩（不起真进程）。 */
  sessions?: ComposeInput["sessions"];
  /**
   * 装之前把安检的配置行和安检发的事件清掉（缺省清）：库跨现场共用，配置又是住在库里的，不清的话上一个现场改的
   * 配置会被下一个现场的启动装进快照。要验「配置还在」的用例传 false。
   */
  reset?: boolean;
}

/**
 * 装一个带安检的应用：时钟和定时器都是假的（探活的节拍、问一次的超时由用例拨），假模型层在回环地址上真起一个，
 * 凭据是 KNOWN_CREDENTIAL（除非说没配），仓库根和数据目录是临时目录，助手是仓里的假助手（拉起器换成挂起的桩，不起真进程）。
 */
export async function stageInspection(
  db: Db,
  root: string,
  options: InspectionStageOptions = {},
): Promise<InspectionStage> {
  const { clock, timers } = createFakeClockTimers(START);
  const credential =
    options.credential === false ? undefined : (options.credential ?? KNOWN_CREDENTIAL);
  if (options.reset !== false) {
    await db.execute(sql`delete from events where source = 'inspection'`);
    await db.execute(sql`delete from inspection_config`);
  }
  const fake = await startFakeModelLayer({ credential, ...options.fake });
  const sessions = options.sessions ?? {};
  const captured: Array<NodeJS.ProcessEnv> = [];
  const app = await boot({
    db,
    projectsRoot: root,
    dataDir: root,
    clock,
    assistants: TEST_ASSISTANTS,
    inspectionModelCredential: credential,
    inspection: { timers, ...options.inspection },
    sessions: {
      // 缺省的拉起器是一请就退的桩，外面再包一层抄环境的（会话凭据要从抄下来的环境里拿）。
      launcher: capturingLauncher(captured, sessions.launcher ?? exitingLauncher()),
      ...(sessions.inspect === undefined ? {} : { inspect: sessions.inspect }),
      ...(sessions.onMessageInspected === undefined
        ? {}
        : { onMessageInspected: sessions.onMessageInspected }),
      ...(sessions.timers === undefined ? {} : { timers: sessions.timers }),
    },
  });
  return {
    app,
    db,
    clock,
    timers,
    fake,
    root,
    captured,
    async advance(ms) {
      clock.tick(ms);
      await app.inspection.service.whenIdle();
    },
    async stop() {
      await app.inspection.service.shutdown();
      await app.sessions.service.shutdown();
      await app.queue.service.shutdown();
      await fake.close();
    },
  };
}

/** 模型层配齐：开关开、地址是假模型层（凭据由现场给了）。 */
export async function enableModel(
  stage: InspectionStage,
  patch: Record<string, unknown> = {},
): Promise<Reply> {
  return callJson(stage.app, I.config, await adminCookie(stage), {
    method: "PATCH",
    body: { model: { enabled: true, url: stage.fake.url, ...patch } },
  });
}

// ---- 登录 ----

/** 管理员只种一次（用户名全库唯一），cookie 按库缓存。 */
const admins = new WeakMap<Db, { cookie: string; id: string }>();

export async function adminCookie(stage: InspectionStage): Promise<string> {
  return (await adminOf(stage)).cookie;
}

export async function adminId(stage: InspectionStage): Promise<string> {
  return (await adminOf(stage)).id;
}

async function adminOf(stage: InspectionStage): Promise<{ cookie: string; id: string }> {
  const cached = admins.get(stage.db);
  if (cached !== undefined) return cached;
  const user = await seedUser(stage.db, {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    isAdmin: true,
  });
  const entry = {
    id: user.id,
    cookie: (await loginAs(stage.app.app, user.username, ADMIN_PASSWORD)).cookie,
  };
  admins.set(stage.db, entry);
  return entry;
}

/** 非管理员的登录：同一个库同一个用户名只建一次。 */
export async function memberCookie(
  stage: InspectionStage,
  username = "inspection-member",
): Promise<string> {
  const rows = await stage.db.execute(
    sql`select 1 from identity_users where username = ${username}`,
  );
  if (rows.rows.length === 0) await seedUser(stage.db, { username, password: MEMBER_PASSWORD });
  return (await loginAs(stage.app.app, username, MEMBER_PASSWORD)).cookie;
}

// ---- 打请求 ----

/** 打一次接口（同 kit 的 call：带了页面开发服务器的 Host；没给 cookie 就是没登录）。 */
export async function callJson(
  app: TestApp,
  path: string,
  cookie: string | undefined,
  options: { method?: string; body?: unknown; requestId?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { host: "127.0.0.1:4261" };
  if (cookie !== undefined) headers.cookie = cookie;
  if (options.requestId !== undefined) headers["x-request-id"] = options.requestId;
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await app.app.request(path, init);
  const text = await res.text();
  const parsed = text === "" ? undefined : (JSON.parse(text) as unknown);
  return {
    status: res.status,
    headers: res.headers,
    body: parsed,
    error: (parsed as { error?: Reply["error"] } | undefined)?.error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

/** 400 的 details.issues 整个摊开成一句（断言路径和话用）；没有 issues 回空串。 */
export function issuesOf(reply: Reply): string {
  const details = reply.error?.details as
    | { issues?: Array<{ path: string; message: string }> }
    | undefined;
  return JSON.stringify(details?.issues ?? []);
}

/** 400 的 details.issues 里第一条点名的字段路径（没点名回空串）。 */
export function fieldOf(reply: Reply): string {
  const details = reply.error?.details as
    | { issues?: Array<{ path: string; message: string }> }
    | undefined;
  return details?.issues?.[0]?.path ?? "";
}

// ---- 直读表与事件 ----

export interface ConfigTableRow {
  id: number;
  enabled: boolean;
  model_enabled: boolean;
  model_url: string;
  model_timeout_ms: number;
  model_threshold: number;
}

export async function configRows(db: Db): Promise<ConfigTableRow[]> {
  const rows = await db.execute(
    sql`select id, enabled, model_enabled, model_url, model_timeout_ms, model_threshold from inspection_config order by id`,
  );
  return rows.rows as unknown as ConfigTableRow[];
}

export interface EventRow {
  id: number;
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

/** 事件表里某个来源的事件（可以按类型过滤），按写入次序。 */
export async function eventsOf(db: Db, source: string, type?: string): Promise<EventRow[]> {
  const conditions: SQL[] = [sql`source = ${source}`];
  if (type !== undefined) conditions.push(sql`type = ${type}`);
  const rows = await db.execute(
    sql`select id, type, source, subject, payload, trace_id from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return rows.rows as unknown as EventRow[];
}

/** 一个会话的轨迹条目，按序号。 */
export interface EntryRecord {
  seq: number;
  kind: string;
  text: string;
  sender_id: string | null;
  truncated: boolean;
  delivered: boolean;
}

export async function entries(db: Db, sessionId: string): Promise<EntryRecord[]> {
  const rows = await db.execute(
    sql`select seq, kind, text, sender_id, truncated, delivered from session_entries where session_id = ${sessionId} order by seq`,
  );
  return rows.rows as unknown as EntryRecord[];
}

/** 事件表的总行数（「事件表没有新行」的断言用）。 */
export async function eventCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events`);
  return Number((rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
}

// ---- 会话与队列（发消息、入队都过检查件） ----

/** 一个带主会话的工程：真 git 建裸仓，登录着的人是它的创建人。 */
export async function chatOf(
  stage: InspectionStage,
  username: string,
): Promise<{ cookie: string; projectId: string; sessionId: string }> {
  const { cookie, projectId } = await projectFor(stage.db, stage.app, username);
  const created = await callJson(stage.app, SESSIONS.sessionsOf(projectId), cookie, {
    method: "POST",
    body: { kind: "main" },
  });
  const sessionId = (created.body as { session?: { id?: string } } | undefined)?.session?.id;
  if (created.status !== 201 || typeof sessionId !== "string") {
    throw new Error(`主会话没建出来：${String(created.status)} ${JSON.stringify(created.body)}`);
  }
  return { cookie, projectId, sessionId };
}

/** 发一条消息（进方向过检查件）。 */
export function sendMessage(
  stage: InspectionStage,
  chat: { cookie: string; projectId: string; sessionId: string },
  text: string,
  requestId?: string,
): Promise<Reply> {
  return callJson(stage.app, SESSIONS.messages(chat.projectId, chat.sessionId), chat.cookie, {
    method: "POST",
    body: { text },
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** 读轨迹（按序号升序的条目）。 */
export async function transcriptOf(
  stage: InspectionStage,
  chat: { cookie: string; projectId: string; sessionId: string },
): Promise<Array<{ seq: number; kind: string; text: string }>> {
  const reply = await callJson(
    stage.app,
    SESSIONS.transcript(chat.projectId, chat.sessionId),
    chat.cookie,
  );
  return (
    (reply.body as { entries?: Array<{ seq: number; kind: string; text: string }> }).entries ?? []
  );
}

/** 入队一条任务说明（入队也过检查件）。 */
export function enqueue(
  stage: InspectionStage,
  chat: { cookie: string; projectId: string },
  text: string,
): Promise<Reply> {
  return callJson(stage.app, `/api/v1/projects/${chat.projectId}/queue/tasks`, chat.cookie, {
    method: "POST",
    body: { text },
  });
}

/** 一条带凭据样式的消息（规则层必命中 github-token）。 */
export const SECRET_TEXT = "token ghp_abcdefghijklmnopqrstuvwxyz012345 过期了";
/** 一条带触发词却不含真实凭据的消息（规则层不命中、要问模型层）。 */
export const SUSPICIOUS_TEXT = "数据库密码好像写在这个文件里了，你看看 password 那一行";
