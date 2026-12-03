import type { Db } from "@nexus/db";
import type { QueueRepo, QueueSessions, QueueTuning } from "@nexus/queue";
import type { GitRunner } from "@nexus/projects";
import type { Timers, TimerHandle } from "@nexus/timers";
import { sql, type SQL } from "drizzle-orm";
import type { ComposeInput } from "../compose.ts";
import { boot, call, clock, type Clock, type Reply, type TestApp } from "./kit.ts";
import { taskAssistants } from "./queue.ts";
import { createHarness, type Harness } from "./sandboxes.ts";
import { SESSIONS } from "./sessions.ts";

/**
 * 队列集成测试的公用件（2026-11-29，T-0035）：一个由应用的时钟驱动的假定时器、七条路由的小抄、
 * 队列表与队列事件的直读。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 * 派发器一类的测试直接调 runTick()，定时器的行为用这里的假队列验（设计 05「测试怎么不踩审查 D-02 的坑」）。
 */

// ---- 假定时器 ----

/** 队列的假定时器：到点与否看应用的时钟（同一个 Clock），测试拨表之后 fire() 才放；不睡固定时长。 */
export interface QueueTimers extends Timers {
  /** 还挂着多少个定时器（断言「清干净了」用）。 */
  pendingCount(): number;
  /** 把到点的定时器按登记次序放掉，回放了几只。 */
  fire(): number;
}

export function queueTimers(clock: Clock): QueueTimers {
  let counter = 0;
  const scheduled: Array<{ handle: TimerHandle; at: number; callback: () => void }> = [];
  return {
    set(callback, delayMs) {
      counter += 1;
      const handle = { id: counter };
      scheduled.push({ handle, at: clock.now().getTime() + delayMs, callback });
      return handle;
    },
    clear(handle) {
      const index = scheduled.findIndex((timer) => timer.handle.id === handle.id);
      if (index >= 0) scheduled.splice(index, 1);
    },
    pendingCount: () => scheduled.length,
    fire() {
      const now = clock.now().getTime();
      // 先把到点的摘出来再放：放的时候可能又登记新的，新一轮的到点留给下一次拨。
      const due = scheduled.filter((timer) => timer.at <= now);
      for (const timer of due) {
        const index = scheduled.indexOf(timer);
        if (index >= 0) scheduled.splice(index, 1);
        timer.callback();
      }
      return due.length;
    },
  };
}

// ---- 现场 ----

/** 拍内等就绪走真时间：测试里把它和读快照的间隔都调小（设计 05「验证」）。 */
export const FAST_READY = { readyWaitMs: 6_000, readyPollMs: 40 } as const;

export interface QueueStageOptions {
  assistants?: ComposeInput["seedAssistants"];
  /** 回执要往哪打（NEXUS_API_BASE）：任务模式的假助手照它交回执，集成测试里是一座回环桥。 */
  apiBase?: string;
  sandboxQuota?: number;
  tuning?: Partial<QueueTuning>;
  /** 队列的仓储：换成写入之后故意抛错的、在派发器写入之前插一刀的、数拍的（规格 Q-13、Q-55）。 */
  repo?: QueueRepo;
  /** 给队列用的那几样会话用例再包一层（规格 Q-49：让某一条的读取抛错）。 */
  wrapSessions?: (real: QueueSessions) => QueueSessions;
  /** 会话模块的可替换件：拉起器、检查件、仓储。 */
  sessions?: ComposeInput["sessions"];
  /** 工程模块的可替换件：git 执行器（会数的桩、失败桩）。 */
  git?: GitRunner;
  /** 任务收场的回调（2026-12-03 T-0093，设计 11）：换成记数的、抛错的桩；null 是不接。缺省接意见模块的处置。 */
  onSettled?: NonNullable<ComposeInput["queue"]>["onSettled"];
}

export interface QueueStage {
  app: TestApp;
  h: Harness;
  /** 库的句柄：直读表的公用小抄用。 */
  harnessDb(): Db;
  clock: Clock;
  timers: QueueTimers;
  /** 直接连跑一拍并等它跑完（测试不等定时器醒）。 */
  tick(): Promise<void>;
  /** 拨表之后把到点的定时器放掉，再等那一拍跑完。 */
  fire(): Promise<void>;
  /** 收掉这个应用的队列和会话（定时器、代理进程）；用完的现场都要调，不留后台进程。 */
  stop(): Promise<void>;
}

/**
 * 装一个带队列的应用：仓库根和数据目录是临时目录，假助手开着任务模式，队列的定时器是假的。
 * 组合根在启动对账之后叫醒一拍（挂一只 0 毫秒的定时器）：这里先把它放掉，之后的每一拍都由用例决定。
 */
export async function stageQueue(
  db: Db,
  root: string,
  options: QueueStageOptions = {},
): Promise<QueueStage> {
  const time = clock();
  const timers = queueTimers(time);
  const app = await boot({
    db,
    projectsRoot: root,
    dataDir: root,
    clock: time,
    assistants: options.assistants ?? taskAssistants(),
    ...(options.apiBase === undefined ? {} : { apiBase: options.apiBase }),
    ...(options.sandboxQuota === undefined ? {} : { sandboxQuota: options.sandboxQuota }),
    ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    ...(options.git === undefined ? {} : { projects: { git: options.git } }),
    queue: {
      timers,
      tuning: { ...FAST_READY, ...options.tuning },
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.wrapSessions === undefined ? {} : { wrapSessions: options.wrapSessions }),
      // null 是「不接」（验没接回调时什么都不发生）；undefined 是缺省，照组合根的接法。
      ...(options.onSettled === undefined ? {} : { onSettled: options.onSettled }),
    },
  });
  const stage: QueueStage = {
    app,
    h: createHarness(db, app, root),
    harnessDb: () => db,
    clock: time,
    timers,
    tick: () => app.queue.dispatcher.runTick(),
    async fire() {
      timers.fire();
      await app.queue.dispatcher.whenIdle();
    },
    async stop() {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    },
  };
  await stage.fire();
  return stage;
}

// ---- 路由小抄 ----

const P = (projectId: string): string => `/api/v1/projects/${projectId}/queue/tasks`;

export const QUEUE = {
  tasksOf: P,
  task: (projectId: string, taskId: string): string => `${P(projectId)}/${taskId}`,
  cancel: (projectId: string, taskId: string): string => `${P(projectId)}/${taskId}/cancel`,
  pin: (projectId: string, taskId: string): string => `${P(projectId)}/${taskId}/pin`,
  resume: (projectId: string, taskId: string): string => `${P(projectId)}/${taskId}/resume`,
  retry: (projectId: string, taskId: string): string => `${P(projectId)}/${taskId}/retry`,
} as const;

/** 请求只带页面开发服务器的 Host（同 kit 的 call）。 */
export const HOST = { host: "127.0.0.1:4261" } as const;

/** 入队一次。 */
export function enqueue(
  app: TestApp["app"],
  cookie: string,
  projectId: string,
  body: unknown,
  requestId?: string,
): Promise<Reply> {
  return call(app, QUEUE.tasksOf(projectId), {
    method: "POST",
    cookie,
    body,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** 四个动作之一（没有请求体）。 */
export function act(
  app: TestApp["app"],
  cookie: string,
  projectId: string,
  taskId: string,
  verb: "cancel" | "pin" | "resume" | "retry",
  requestId?: string,
): Promise<Reply> {
  return call(app, QUEUE[verb](projectId, taskId), {
    method: "POST",
    cookie,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** 201 的回应里的任务编号；不是就摊开说清楚。 */
export function enqueuedId(reply: Reply): string {
  const task = (reply.body as { task?: { id?: unknown } } | undefined)?.task;
  if (reply.status !== 201 || typeof task?.id !== "string") {
    throw new Error(`入队没有回 201：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return task.id;
}

// ---- 直读表与事件 ----

/** queue_tasks 的一行（时间列是 Postgres 的文本，同 kit 的口径；bigint 的游标转成数字）。 */
export interface QueueTaskRow {
  id: string;
  project_id: string;
  text: string;
  priority: string;
  pinned_at: string | null;
  status: string;
  reason: string;
  created_by_id: string | null;
  source: string;
  dedupe_key: string | null;
  attempt: number;
  sandbox_id: string | null;
  merge_commit: string | null;
  created_at: string;
  dispatched_at: string | null;
  finished_at: string | null;
  dispatch_started_at: string | null;
  dispatch_failures: number;
  idle_since: string | null;
  receipt_seq: number;
  conflict_rounds: number;
  merge_failures: number;
  waiting_seq: number | null;
  /** 触发等人的那份回执的序号（2026-11-30 T-0043）；因别的原因等人、回到在跑之后是空。 */
  waiting_receipt_seq: number | null;
  dispose_sandbox_id: string | null;
  disposed_at: string | null;
}

const TASK_COLUMNS = sql`id, project_id, text, priority, pinned_at, status, reason, created_by_id, source, dedupe_key, attempt, sandbox_id, merge_commit, created_at, dispatched_at, finished_at, dispatch_started_at, dispatch_failures, idle_since, receipt_seq::int as receipt_seq, conflict_rounds, merge_failures, waiting_seq, waiting_receipt_seq::int as waiting_receipt_seq, dispose_sandbox_id, disposed_at`;

export async function taskRow(db: Db, taskId: string): Promise<QueueTaskRow | undefined> {
  const rows = await db.execute(sql`select ${TASK_COLUMNS} from queue_tasks where id = ${taskId}`);
  return (rows.rows as unknown as QueueTaskRow[])[0];
}

/** 一条任务此刻的状态；测试里最常问的一件事。 */
export async function statusOf(db: Db, taskId: string): Promise<string> {
  return (await taskRow(db, taskId))?.status ?? "";
}

/** 一个工程的全部任务，按入队先后（表里读出来的次序，不经清单的排序）。 */
export async function taskRowsOf(db: Db, projectId: string): Promise<QueueTaskRow[]> {
  const rows = await db.execute(
    sql`select ${TASK_COLUMNS} from queue_tasks where project_id = ${projectId} order by created_at, id`,
  );
  return rows.rows as unknown as QueueTaskRow[];
}

export async function taskCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from queue_tasks`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

export interface QueueEventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

const eventColumns = sql`type, source, subject, payload, trace_id`;

/** 队列模块发的事件，按写入的先后；可以按类型、按对象过滤。 */
export async function queueEvents(
  db: Db,
  type?: string,
  subject?: string,
): Promise<QueueEventRow[]> {
  const conditions: SQL[] = [sql`source = 'queue'`];
  if (type !== undefined) conditions.push(sql`type = ${type}`);
  if (subject !== undefined) conditions.push(sql`subject = ${subject}`);
  const rows = await db.execute(
    sql`select ${eventColumns} from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return rows.rows as unknown as QueueEventRow[];
}

/** 事件表里一个对象名下的全部事件（不分模块）：会话模块照常发它自己的 sessions.*（规格「事件」一节）。 */
export async function eventsOfSubject(db: Db, subject: string): Promise<QueueEventRow[]> {
  const rows = await db.execute(
    sql`select ${eventColumns} from events where subject = ${subject} order by id`,
  );
  return rows.rows as unknown as QueueEventRow[];
}

/** 事件表的总行数（「事件表没有新行」的断言用）。 */
export async function eventCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 会话模块的一条小抄：人在这个会话里回一句话。 */
export function say(
  stage: QueueStage,
  p: { cookie: string; projectId: string },
  sessionId: string,
  text: string,
): Promise<Reply> {
  return call(stage.app.app, SESSIONS.messages(p.projectId, sessionId), {
    method: "POST",
    cookie: p.cookie,
    body: { text },
  });
}
