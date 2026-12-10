import type { Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import type { ComposeInput } from "../compose.ts";
import { boot, call, clock, type Clock, type Reply, type TestApp } from "./kit.ts";
import { taskAssistants, startReceiptBridge, type ReceiptBridge } from "./queue.ts";
import { queueTimers, type QueueTimers } from "./queue-stage.ts";
import { signIn, type Session } from "./projects.ts";
import { createHarness, newProject, type Harness } from "./sandboxes.ts";
import { capturingLauncher } from "./sessions.ts";

/**
 * 意见集成测试的公用件（2026-12-03，T-0093；设计 11「验证」的公用件一段）：现场（管理员、甲乙各一个工程）、
 * 十条路由的小抄、直读三张表和事件表、写入后抛错的仓储、计数的事实桩与入队桩。
 * 只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 * 队列的定时器是假的（同队列的现场）：接受进队列之后的每一拍都由用例决定，不会被后台那一拍抢走。
 */

export interface FeedbackStageOptions {
  feedback?: ComposeInput["feedback"];
  queue?: ComposeInput["queue"];
  sessions?: ComposeInput["sessions"];
  /** 起回环桥并抄下代理的环境：要假助手真交回执的用例（收场那几个）才要。 */
  bridge?: boolean;
}

export interface FeedbackStage {
  app: TestApp;
  db: Db;
  h: Harness;
  clock: Clock;
  timers: QueueTimers;
  /** 管理员 chief，已登录。 */
  admin: Session;
  bridge: ReceiptBridge | undefined;
  /** 代理每次拉起时抄下来的环境（有会话凭据，测试拿它直接交回执）。 */
  captured: Array<NodeJS.ProcessEnv>;
  /** 直接跑一拍并等它跑完。 */
  tick(): Promise<void>;
  /** 拨表之后把到点的定时器放掉，再等那一拍跑完。 */
  fire(): Promise<void>;
  /** 同一个库再装一个应用（启动对账的用例、换检查件的用例）：沿用根目录、桥和定时器，可换可替换件。调用方负责收掉它。 */
  reboot(options?: Pick<FeedbackStageOptions, "feedback" | "queue" | "sessions">): Promise<TestApp>;
  /** 收掉这个应用的队列和会话、关桥。用完的现场都要调，不留后台进程。 */
  stop(): Promise<void>;
}

/** 装一个带意见的应用：仓库根和数据目录是临时目录，假助手开着任务模式，管理员 chief 已登录。 */
export async function stageFeedback(
  db: Db,
  root: string,
  options: FeedbackStageOptions = {},
): Promise<FeedbackStage> {
  const time = clock();
  const timers = queueTimers(time);
  const captured: Array<NodeJS.ProcessEnv> = [];
  // 桥要在 boot 之前起（apiBase 是启动配置），应用要 boot 之后才有：桥的取值函数晚一步拿。
  const holder: { app: TestApp["app"] | undefined } = { app: undefined };
  const bridge = options.bridge
    ? await startReceiptBridge(() => {
        if (holder.app === undefined) throw new Error("应用还没装好");
        return holder.app;
      })
    : undefined;
  const base = {
    db,
    projectsRoot: root,
    dataDir: root,
    clock: time,
    assistants: taskAssistants(),
    ...(bridge === undefined ? {} : { apiBase: bridge.base }),
  };
  const assemble = (next: Pick<FeedbackStageOptions, "feedback" | "queue" | "sessions"> = {}) => {
    const feedback = next.feedback ?? options.feedback;
    const sessions = { ...options.sessions, ...next.sessions };
    return {
      ...base,
      ...(feedback === undefined ? {} : { feedback }),
      ...(Object.keys(sessions).length === 0
        ? {}
        : { sessions: { launcher: capturingLauncher(captured), ...sessions } }),
      queue: { timers, ...options.queue, ...next.queue },
    };
  };
  const app = await boot(assemble());
  holder.app = app.app;
  const stage: FeedbackStage = {
    app,
    db,
    h: createHarness(db, app, root),
    clock: time,
    timers,
    admin: await signIn(db, app.app, "chief", true),
    bridge,
    captured,
    tick: () => app.queue.dispatcher.runTick(),
    async fire() {
      timers.fire();
      await app.queue.dispatcher.whenIdle();
    },
    reboot: (next) => boot(assemble(next)),
    async stop() {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
      await bridge?.close();
    },
  };
  // 组合根在启动对账之后叫醒一拍：先把它放掉，之后的每一拍都由用例决定（同 stageQueue）。
  await stage.fire();
  return stage;
}

// ---- 账号与工程 ----

export interface Person {
  cookie: string;
  projectId: string;
  slug: string;
  userId: string;
}

/** 一个普通账号加它建的工程（创建者看得见；不在任何组，看不见别人的）。 */
export async function person(stage: FeedbackStage, name: string): Promise<Person> {
  const p = await newProject(stage.h, name);
  return { ...p, userId: await userIdOfProject(stage.db, p.projectId) };
}

export async function userIdOfProject(db: Db, projectId: string): Promise<string> {
  const rows = await db.execute(sql`select created_by_id from projects where id = ${projectId}`);
  const id = (rows.rows as unknown as Array<{ created_by_id: string }>)[0]?.created_by_id;
  if (id === undefined) throw new Error(`工程 ${projectId} 不在`);
  return id;
}

// ---- 路由小抄 ----

const B = "/api/v1/feedback";

export const FEEDBACK = {
  create: B,
  mine: `${B}/mine`,
  counts: `${B}/counts`,
  list: (query: Record<string, string> = {}): string => {
    const qs = new URLSearchParams(query).toString();
    return qs === "" ? B : `${B}?${qs}`;
  },
  like: (id: string): string => `${B}/${id}/like`,
  replies: (id: string): string => `${B}/${id}/replies`,
  accept: (id: string): string => `${B}/${id}/accept`,
  reject: (id: string): string => `${B}/${id}/reject`,
  question: (id: string): string => `${B}/${id}/question`,
  note: (id: string): string => `${B}/${id}/note`,
} as const;

export type Verb = "accept" | "reject" | "question" | "note";

/** 提交一条意见：body 是整个请求体（projectId、type、text）。 */
export function submit(
  app: TestApp["app"],
  cookie: string,
  body: unknown,
  requestId?: string,
): Promise<Reply> {
  return call(app, FEEDBACK.create, {
    method: "POST",
    cookie,
    body,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

export function like(
  app: TestApp["app"],
  cookie: string,
  feedbackId: string,
  liked: boolean,
  requestId?: string,
): Promise<Reply> {
  return call(app, FEEDBACK.like(feedbackId), {
    method: "PUT",
    cookie,
    body: { liked },
    ...(requestId === undefined ? {} : { requestId }),
  });
}

export function reply(
  app: TestApp["app"],
  cookie: string,
  feedbackId: string,
  text: unknown,
  requestId?: string,
): Promise<Reply> {
  return call(app, FEEDBACK.replies(feedbackId), {
    method: "POST",
    cookie,
    body: { text },
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** 分拣的四个动作之一。accept 的体可省（undefined 就不带）。 */
export function triage(
  app: TestApp["app"],
  cookie: string,
  feedbackId: string,
  verb: Verb,
  body?: unknown,
  requestId?: string,
): Promise<Reply> {
  return call(app, FEEDBACK[verb](feedbackId), {
    method: "POST",
    cookie,
    ...(body === undefined ? {} : { body }),
    ...(requestId === undefined ? {} : { requestId }),
  });
}

export type Item = {
  id: string;
  projectId: string;
  createdById: string;
  type: string;
  text: string;
  status: string;
  taskId: string;
  mergeCommit: string;
  likeCount: number;
  liked: boolean;
  sourceNode?: string | null | undefined;
  remoteFeedbackId?: string | null | undefined;
  createdAt: string;
  updatedAt: string;
  posts: Array<{ id: string; kind: string; createdById: string | null; text: string; at: string }>;
};

/** 201 或 200 回应里的那条意见；不是就摊开说清楚。 */
export function itemOf(reply: Reply): Item {
  const item = (reply.body as { item?: Item } | undefined)?.item;
  if (item === undefined || (reply.status !== 201 && reply.status !== 200)) {
    throw new Error(`回应里没有意见：${String(reply.status)} ${JSON.stringify(reply.body)}`);
  }
  return item;
}

/** 提交一条并把编号和原文都记住（多数用例的第一步）。 */
export async function submitItem(
  stage: FeedbackStage,
  p: { cookie: string; projectId: string },
  text = "登录之后页面是白的",
  extra: Record<string, unknown> = {},
): Promise<Item> {
  return itemOf(
    await submit(stage.app.app, p.cookie, { projectId: p.projectId, type: "bug", text, ...extra }),
  );
}

// 直读表和桩住在自己的文件里（铁律 8）：这里原样转出口，用例照旧只 import 这一个。
export * from "./feedback-tables.ts";
export * from "./feedback-stubs.ts";
