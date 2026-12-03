import type { Db } from "@nexus/db";
import type { GitRunner } from "@nexus/projects";
import type { AssistantInput, Inspection, ProcessLauncher, SessionsRepo } from "@nexus/sessions";
import type { Timers } from "@nexus/timers";
import { createSessionsRepo, createSpawnLauncher } from "@nexus/sessions";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { create } from "./projects.ts";
import { boot, loginAs, seedUser, type Reply, type TestApp } from "./kit.ts";
import type { SessionsOptions } from "../sessions-module.ts";

/**
 * 会话模块集成测试的公用件：仓里假助手的配置、几样桩（挂起的拉起器、会抛错的拉起器、计数 git）、
 * 事件表与会话表的直读。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

/** 仓里假助手（规格 A-27）的路径：node 直接跑 .ts。 */
export const FAKE_ASSISTANT = join(
  import.meta.dirname,
  "../../../../modules/sessions/testing/fake-assistant.ts",
);

/** 可用的助手指向假助手；不可用的指向一个不存在的命令（A-07 的验收）。 */
export const TEST_ASSISTANTS: readonly AssistantInput[] = [
  { id: "fake", name: "假助手", command: [process.execPath, FAKE_ASSISTANT] },
  { id: "missing", name: "装丢了", command: ["nexus-assistant-not-installed-xyz"] },
];

/** 一个挂起的进程：永不就绪、永不自己退出；强杀时算它死（真机器上 taskkill 恒杀得动）。 */
export function hangingLauncher(calls: string[] = []): ProcessLauncher {
  return () => {
    calls.push("launch");
    const stdout = new PassThrough();
    const exits: Array<(code: number | null) => void> = [];
    return {
      pid: 4_000_000 + calls.length,
      stdout,
      stderr: null,
      writeLine() {
        // 收下但不回话：挂起的桩。
      },
      onExit(callback) {
        exits.push(callback);
      },
      requestExit() {},
      async forceKill() {
        for (const callback of exits.splice(0)) callback(137);
      },
    };
  };
}

/** 当场抛错的拉起器（A-14：500 sessions_start_failed，不留进程）。 */
export function throwingLauncher(calls: string[] = []): ProcessLauncher {
  return () => {
    calls.push("launch");
    throw new Error("桩：拉起当场失败");
  };
}

/**
 * 真拉起（或接任意拉起器）但把每次的环境变量抄一份：凭据只活在铸出它的那次拉起里
 * （A-25），测试要拿真凭据交回执，就从这里抄。
 */
export function capturingLauncher(
  captured: Array<NodeJS.ProcessEnv> = [],
  inner: ProcessLauncher = createSpawnLauncher(),
): ProcessLauncher {
  return (options) => {
    captured.push({ ...options.env });
    return inner(options);
  };
}

/**
 * 真拉起（或接任意拉起器）但把每次写进代理标准输入的行抄一份：投递命令的形状在执行器这侧观测
 * （2026-11-29，审查 D-01——附件的结构化字段、正文不带路径，靠它钉住，不靠助手的回声）。
 */
export function capturingStdin(
  lines: string[],
  inner: ProcessLauncher = createSpawnLauncher(),
): ProcessLauncher {
  return (options) => {
    const proc = inner(options);
    return {
      pid: proc.pid,
      stdout: proc.stdout,
      stderr: proc.stderr,
      writeLine(line: string) {
        lines.push(line);
        proc.writeLine(line);
      },
      onExit(callback) {
        proc.onExit(callback);
      },
      requestExit() {
        proc.requestExit();
      },
      forceKill() {
        return proc.forceKill();
      },
    };
  };
}

/** 计数的 git 桩（A-09、A-36：总览、会话状态、读轨迹一个子进程都不起）。 */
export function countingGit(calls: string[][] = []): GitRunner {
  return {
    async run(args) {
      calls.push([...args]);
      return { stdout: "", stderr: "" };
    },
  };
}

/** 恒拦的检查件（A-31：422 什么都不落）。 */
export const blockingInspection: Inspection = (text) => ({
  text,
  hits: [{ type: "everything", count: 1 }],
  verdict: "blocked",
});

/** 恒放行的检查件（A-30：原文进轨迹）。 */
export const passingInspection: Inspection = (text) => ({ text, hits: [], verdict: "passed" });

/**
 * 写入之后故意抛错的仓储（A-28、A-62、A-69：回滚后条目和事件都没有）。
 * 只在条目、回执、会话的写入上炸：被测的写路径才是那三条。
 */
export function repoThatThrowsAfterWrite(): SessionsRepo & { arm(): void } {
  const real = createSessionsRepo();
  // arm() 之后这些写入才炸：启动对账（A-65）也要走 appendEntry，别把 boot 炸了。
  const state = { armed: false };
  const boom = (): never => {
    throw new Error("桩：写入后抛错");
  };
  const repo: SessionsRepo = {
    ...real,
    appendEntry(tx, sessionId, entry) {
      return real.appendEntry(tx, sessionId, entry).then((row) => {
        if (state.armed) boom();
        return row;
      });
    },
    async insertReceipt(tx, row) {
      const receipt = await real.insertReceipt(tx, row);
      if (state.armed) boom();
      return receipt;
    },
    async insertSession(tx, row) {
      const session = await real.insertSession(tx, row);
      if (state.armed) boom();
      return session;
    },
  };
  return Object.assign(repo, {
    arm: (): void => {
      state.armed = true;
    },
  });
}

// ---- 装配与种数据 ----

export const SESSIONS = {
  assistants: "/api/v1/assistants",
  overview: "/api/v1/overview",
  sessionsOf: (projectId: string): string => `/api/v1/projects/${projectId}/sessions`,
  session: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}`,
  start: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}/start`,
  stop: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}/stop`,
  interrupt: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}/interrupt`,
  messages: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}/messages`,
  transcript: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}/transcript`,
  attachments: (projectId: string): string => `/api/v1/projects/${projectId}/attachments`,
  stream: (projectId: string, sessionId: string): string =>
    `/api/v1/projects/${projectId}/sessions/${sessionId}/stream`,
  receipts: "/api/v1/receipts",
  sandboxesOf: (projectId: string): string => `/api/v1/projects/${projectId}/sandboxes`,
  sandboxMerge: (projectId: string, sandboxId: string): string =>
    `/api/v1/projects/${projectId}/sandboxes/${sandboxId}/merge`,
  sandboxDiscard: (projectId: string, sandboxId: string): string =>
    `/api/v1/projects/${projectId}/sandboxes/${sandboxId}/discard`,
} as const;

export interface StageOptions {
  /** 助手的种子（ASSISTANTS）。语义是「换成这一份」：boot 先清后灌（2026-12-02 T-0067）。 */
  assistants?: readonly unknown[];
  chatQuota?: number;
  /** 每工程在役沙盒的上限（A-45，缺省 2）。 */
  sandboxQuota?: number;
  /** 回执要往哪打（NEXUS_API_BASE）：代理进程的环境变量，第 5 片的任务模式假助手照它交回执。 */
  apiBase?: string;
  launcher?: ProcessLauncher;
  inspect?: Inspection;
  /** 落轨迹之后的那一声换成记数的桩（2026-12-03 T-0095，设计 12 裁决 1 的 A）。 */
  onMessageInspected?: SessionsOptions["onMessageInspected"];
  repo?: SessionsRepo;
  /** 假定时器（拨表就着）：启动超时和没响应提醒不真等（A-14、A-22）。 */
  timers?: Timers;
  dataDir?: string;
  now?: () => Date;
  git?: Parameters<typeof boot>[0]["projects"];
  /** 试一下的单次上界（设计 04b）。缺省 30 秒；测试拨小。 */
  probeTimeoutMs?: number;
}

/** 装一个带会话模块的应用：仓库根和数据目录都是临时目录；甲、乙（普通）和管理员都带着登录。 */
export async function stageSessions(
  db: Db,
  root: string,
  options: StageOptions = {},
): Promise<TestApp> {
  return boot({
    db,
    projectsRoot: root,
    dataDir: options.dataDir ?? root,
    assistants: options.assistants ?? TEST_ASSISTANTS,
    ...(options.chatQuota === undefined ? {} : { chatQuota: options.chatQuota }),
    ...(options.sandboxQuota === undefined ? {} : { sandboxQuota: options.sandboxQuota }),
    ...(options.apiBase === undefined ? {} : { apiBase: options.apiBase }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
    ...sessionsOptions(options),
    ...(options.git === undefined ? {} : { projects: options.git }),
  });
}

/** 会话模块的可替换件只带了给了的那几样进 boot（onMessageInspected 是 2026-12-03 T-0095 加的可省回调）。 */
function sessionsOptions(options: StageOptions): { sessions?: SessionsOptions } {
  const sessions = {
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    ...(options.inspect === undefined ? {} : { inspect: options.inspect }),
    ...(options.onMessageInspected === undefined
      ? {}
      : { onMessageInspected: options.onMessageInspected }),
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
  };
  return Object.keys(sessions).length === 0 ? {} : { sessions };
}

/** projectFor 种的账号的口令：同一个库换个应用再登录时用它（队列的派发测试要换好几回应用）。 */
export const SESSION_TEST_PASSWORD = "session-tests-pw";

/** 同一个库里每个工程都要一个没用过的短名：按调用次序编。 */
let projectSeq = 0;

/** 甲的工程（真 git 建好裸仓）；返回登录着的 cookie 和工程编号。 */
export async function projectFor(
  db: Db,
  app: TestApp,
  username = "alice",
): Promise<{ cookie: string; projectId: string }> {
  projectSeq += 1;
  const unique = `${username}-${String(projectSeq)}`;
  const password = SESSION_TEST_PASSWORD;
  await seedUser(db, { username: unique, password });
  const login = await loginAs(app.app, unique, password);
  const created = await create(app.app, login.cookie, { slug: `alpha-${unique}` });
  const body = created.body as { project?: { id?: string } };
  const projectId = body.project?.id;
  if (created.status !== 201 || typeof projectId !== "string") {
    throw new Error(`工程没建出来：${String(created.status)}`);
  }
  return { cookie: login.cookie, projectId };
}

// ---- 直读表与事件 ----

export interface SessionEventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

/** 会话模块发的全部事件，按写入次序（A-67 的逐场景断言用）。 */
export async function sessionsEvents(db: Db, type?: string): Promise<SessionEventRow[]> {
  const conditions: SQL[] = [sql`source = 'sessions'`];
  if (type !== undefined) conditions.push(sql`type = ${type}`);
  const rows = await db.execute(
    sql`select type, source, subject, payload, trace_id from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return (rows.rows as Array<Record<string, unknown>>).map((row) => ({
    type: row.type as string,
    source: row.source as string,
    subject: (row.subject ?? null) as string | null,
    payload: row.payload as Record<string, unknown>,
    trace_id: (row.trace_id ?? null) as string | null,
  }));
}

export interface SessionTableRow {
  id: string;
  kind: string;
  name: string;
  assistant: string;
  status: string;
  working: boolean;
  last_seq: number;
  last_exit_reason: string | null;
  created_by_id: string | null;
}

export async function sessionRows(db: Db): Promise<SessionTableRow[]> {
  const rows = await db.execute(
    sql`select id, kind, name, assistant, status, working, last_seq, last_exit_reason, created_by_id from sessions order by created_at, id`,
  );
  return rows.rows as unknown as SessionTableRow[];
}

export interface EntryTableRow {
  session_id: string;
  seq: number;
  kind: string;
  text: string;
  tool: string;
  call_id: string;
  sender_id: string | null;
  truncated: boolean;
  delivered: boolean;
}

export async function entryRows(db: Db, sessionId?: string): Promise<EntryTableRow[]> {
  const rows =
    sessionId === undefined
      ? await db.execute(sql`select * from session_entries order by session_id, seq`)
      : await db.execute(
          sql`select * from session_entries where session_id = ${sessionId} order by seq`,
        );
  return rows.rows as unknown as EntryTableRow[];
}

/** 会话表里一个会话的原始行（重启对账的用例直写表用）。 */
export async function rawSession(
  db: Db,
  sessionId: string,
): Promise<Record<string, unknown> | undefined> {
  const rows = await db.execute(sql`select * from sessions where id = ${sessionId}`);
  return (rows.rows as Array<Record<string, unknown>>)[0];
}

/** 回应里有没有服务器上的路径（规格 A-06）。原样、JSON 转义、正斜杠三种写法都查。 */
export function leaksPath(text: string, path: string): boolean {
  const forms = [path, JSON.stringify(path).slice(1, -1), path.split("\\").join("/")];
  return forms.some((form) => form !== "" && text.includes(form));
}

/** 从 201 的回应里拿会话编号；不是 201 就把回应摊开说清楚。 */
export function sessionOf(reply: Reply): string {
  const body = reply.body as { session?: { id?: string } } | undefined;
  const id = body?.session?.id;
  if (typeof id !== "string") {
    throw new Error(`回应里没有会话：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return id;
}

/** 传一个 multipart 文件（A-39 的验收用真表单）。 */
export async function uploadForm(
  app: TestApp["app"],
  cookie: string,
  projectId: string,
  file: { name: string; content: Buffer | string; type?: string },
): Promise<Reply> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([file.content], { type: file.type ?? "application/octet-stream" }),
    file.name,
  );
  const res = await app.request(SESSIONS.attachments(projectId), {
    method: "POST",
    headers: { cookie, host: "127.0.0.1:4261" },
    body: form,
  });
  const text = await res.text();
  const body = text === "" ? undefined : (JSON.parse(text) as unknown);
  const error = (
    body as { error?: { code: string; message: string; requestId: string } } | undefined
  )?.error;
  return {
    status: res.status,
    headers: res.headers,
    body,
    error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  } satisfies Reply;
}
