import type { Db } from "@nexus/db";
import type { Visibility } from "@nexus/projects";
import { platformCaller, type AssistantInput, type Caller, type SandboxRow } from "@nexus/sessions";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { TestApp } from "./kit.ts";
import {
  createHarness,
  credentialCount,
  mutableGit,
  newProject,
  until,
  type Harness,
  type Project,
} from "./sandboxes.ts";
import {
  capturingLauncher,
  rawSession,
  SESSIONS,
  sessionsEvents,
  stageSessions,
} from "./sessions.ts";
import { FAKE_ASSISTANT } from "./sessions.ts";

/**
 * 第 5 片（队列）集成测试的公用件（2026-11-29，T-0034 先立）：平台调用方的测试现场、回环桥、
 * 假助手的任务模式配置、沙盒与回执的直读。只有集成测试和量测（*.integration.test.ts、*.perf.test.ts）会 import 它。
 */

// ---- 平台调用方的现场 ----

/** 谁都看不见的可见性判定（同 projects-list 的 nobodyScope）。 */
const nobodySees: Visibility = () => ({
  kind: "filtered",
  creatorId: "00000000-0000-4000-8000-000000000000",
  groupIds: [],
});

export interface PlatformStage {
  db: Db;
  /** 人什么都看不见的应用：平台调用方在它上面能成，才证明它没走可见性（规格裁决 5）。 */
  blind: TestApp;
  h: Harness;
  /** 可见性照常的应用：人调的分支在这里当对照。 */
  seen: TestApp;
  hs: Harness;
  /** 两个应用共用的 git 转发件：换成会数的桩、量完换回真 git（只读库的断言用）。 */
  mutable: ReturnType<typeof mutableGit>;
  /** blind 每次拉起代理时抄下来的环境：里面有会话凭据，测试拿它直接交回执。 */
  captured: Array<NodeJS.ProcessEnv>;
  shutdown(): Promise<void>;
}

/** 装平台调用方的测试现场：一个谁都看不见的应用、一个可见性照常的应用，共用同一个库和仓库根。 */
export async function stagePlatformCaller(db: Db, root: string): Promise<PlatformStage> {
  const mutable = mutableGit();
  const captured: Array<NodeJS.ProcessEnv> = [];
  const blind = await stageSessions(db, root, {
    launcher: capturingLauncher(captured),
    git: { git: mutable.runner, canSee: nobodySees },
  });
  const seen = await stageSessions(db, root, { git: { git: mutable.runner } });
  return {
    db,
    blind,
    h: createHarness(db, blind, root),
    seen,
    hs: createHarness(db, seen, root),
    mutable,
    captured,
    async shutdown() {
      await blind.sessions.service.shutdown();
      await seen.sessions.service.shutdown();
    },
  };
}

/** 甲的工程加上甲的编号（平台「替谁做的」要一个真账号）。 */
export async function platformProject(
  stage: PlatformStage,
  prefix: string,
): Promise<Project & { userId: string }> {
  const p = await newProject(stage.h, prefix);
  return { ...p, userId: await userIdOfProject(stage.db, p.projectId) };
}

/** 一个真账号形状的调用方（对照用：同一个人以账号的身份调）。 */
export function person(userId: string): Caller {
  return { id: userId, isAdmin: false, groupIds: [] };
}

/** 平台建一个沙盒（真 git、真拉起），回沙盒行。不是 created 就把结果摊开。 */
export async function platformSandbox(
  stage: PlatformStage,
  p: Project,
  task: string,
  actor: ReturnType<typeof platformCaller> = platformCaller(),
): Promise<SandboxRow> {
  const result = await stage.blind.sessions.service.createSandbox(
    actor,
    p.projectId,
    { task },
    undefined,
  );
  if (result.kind !== "created") throw new Error(`平台建沙盒没有成：${result.kind}`);
  return result.view.row;
}

/** 等一个会话 running（代理报了就绪）。 */
export function waitRunning(db: Db, sessionId: string): Promise<void> {
  return until(db, "沙盒会话 running", async () => {
    return (await rawSession(db, sessionId))?.status === "running";
  });
}

/** 等一个会话停成某个原因、进程死透（凭据行删光是 finalize 的最后一步，比状态硬）。 */
export function waitSettled(db: Db, sessionId: string, reason: string): Promise<void> {
  return until(db, `会话停成 ${reason}`, async () => {
    const row = await rawSession(db, sessionId);
    return (
      row?.status === "stopped" &&
      row.last_exit_reason === reason &&
      (await credentialCount(db, sessionId)) === 0
    );
  });
}

/** 会话模块发的某一种事件里，subject 是它的那几条，按写入次序。 */
export async function eventsOf(db: Db, type: string, subject: string) {
  return (await sessionsEvents(db, type)).filter((row) => row.subject === subject);
}

/**
 * 等某个会话的某种事件至少 count 条。「状态落库」和「发事件」是两步（就绪是先置 running 再发 started，
 * 收尾是先删凭据再发 stopped）：断言事件之前先等事件本身，别拿 waitRunning/waitSettled 的返回赌先后。
 * 2026-11-29 实弹：只等到状态就断言的用例在全套并跑下输过一回（审查 D-02 的时敏缝隙族）。
 */
export function waitEvents(db: Db, type: string, subject: string, count: number): Promise<void> {
  return until(db, `${type} 到 ${String(count)} 条`, async () => {
    return (await eventsOf(db, type, subject)).length >= count;
  });
}

/**
 * 退出码随平台与信号而变（Windows 上是 1，POSIX 上被信号杀是空）——本机是 Windows、CI 是 Linux，
 * 断言时把它摘出去单看。
 */
export function withoutExitCode(payload: Record<string, unknown>): Record<string, unknown> {
  const { exitCode, ...rest } = payload;
  if (exitCode !== null && typeof exitCode !== "number")
    throw new Error(`退出码的形状不对：${String(exitCode)}`);
  return rest;
}

/** 用会话凭据直接交一份回执（不验「代理自己交」的用例用；代理自己交的在任务模式的用例里）。 */
export async function postReceipt(
  app: TestApp,
  token: string | undefined,
  body: unknown,
): Promise<{ status: number; receipt: { seq: number } }> {
  const res = await app.app.request(SESSIONS.receipts, {
    method: "POST",
    headers: {
      host: "127.0.0.1:4261",
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    receipt: ((await res.json()) as { receipt: { seq: number } }).receipt,
  };
}

/** 某个会话最近一次拉起时的凭据（抄来的环境里按会话编号找，取最后一个）。 */
export function credentialOf(
  captured: ReadonlyArray<NodeJS.ProcessEnv>,
  sessionId: string,
): string | undefined {
  return captured.filter((env) => env.NEXUS_SESSION_ID === sessionId).at(-1)
    ?.NEXUS_SESSION_CREDENTIAL;
}

/** 一个没登录过的请求（访问闸的话用它试）：只带页面开发服务器的 Host，外加调用方给的请求头。 */
export function anonymous(init: RequestInit, headers: Record<string, string> = {}): RequestInit {
  return {
    ...init,
    headers: {
      host: "127.0.0.1:4261",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
  };
}

// ---- 回环桥 ----

/** 回环桥：起在 127.0.0.1 的一个空闲端口上，把请求原样转给 app.request()。 */
export interface ReceiptBridge {
  /** 给 NEXUS_API_BASE 用的地址（代理往它下面 POST /api/v1/receipts）。 */
  base: string;
  /** 到此刻转过的请求数。 */
  readonly hits: number;
  /** 关掉：不再接新连接，在途的连接一并收掉。测试的 afterAll 必须调，不留后台监听。 */
  close(): Promise<void>;
}

/**
 * 集成测试的应用不起监听（测试直接打 app.request()），代理进程却要真往一个地址交回执。
 * 这座桥补上那一段：node:http 起在回环上，端口给 0——系统挑一个空闲的，不假设哪个端口空着。
 * 应用可以晚于桥就绪：target 是个取值函数，第一次请求进来时才取。
 */
export async function startReceiptBridge(target: () => TestApp["app"]): Promise<ReceiptBridge> {
  let hits = 0;
  const server: Server = createServer((req, res) => {
    hits += 1;
    void (async () => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const headers = new Headers();
        for (const name of ["host", "content-type", "authorization"]) {
          const value = req.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        const body = Buffer.concat(chunks);
        const init: RequestInit = { method: req.method ?? "GET", headers };
        if (body.length > 0) init.body = body;
        const reply = await target().request(req.url ?? "/", init);
        const payload = Buffer.from(await reply.arrayBuffer());
        const requestId = reply.headers.get("x-request-id");
        res.writeHead(reply.status, {
          "content-type": reply.headers.get("content-type") ?? "application/json",
          "content-length": String(payload.length),
          ...(requestId === null ? {} : { "x-request-id": requestId }),
        });
        res.end(payload);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "bridge_failed", message: String(err), requestId: randomUUID() },
          }),
        );
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("回环桥没有拿到端口");
  return {
    base: `http://127.0.0.1:${String(address.port)}`,
    get hits() {
      return hits;
    },
    async close() {
      // fetch 的连接是保持打开的：先收掉它们，close 才等得到。
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---- 假助手的任务模式 ----

/**
 * 假助手的任务模式（设计 05「会话模块要加的几样」第 9 条）：带暗号的消息才照办、照平台的说明交回执；
 * 不带的照旧回声。extra 接在后面，比如再配一个没开任务模式的同款助手当对照。
 */
/** 长回合的任务假助手（A-49 的在忙、Q-24 的「交了 done 还在长回合里」）。要和 taskAssistants 一起给：队列建沙盒不点名。 */
export const LONG_ASSISTANT: AssistantInput = {
  id: "long",
  name: "长回合的任务助手",
  command: [process.execPath, FAKE_ASSISTANT],
  env: { FAKE_MODE: "long_turn", FAKE_TASK_MODE: "1" },
};

export function taskAssistants(extra: readonly AssistantInput[] = []): readonly AssistantInput[] {
  return [
    {
      id: "task",
      name: "任务假助手",
      command: [process.execPath, FAKE_ASSISTANT],
      env: { FAKE_TASK_MODE: "1" },
    },
    ...extra,
  ];
}

// ---- 直读表 ----

export interface SandboxRecord {
  id: string;
  session_id: string;
  created_by_id: string | null;
  merged_by_id: string | null;
  merge_commit: string | null;
  merged_at: string | null;
  discarded_at: string | null;
}

/** 沙盒行的记账列（时间列是 Postgres 的文本，同 kit 的口径）。 */
export async function sandboxRowOf(db: Db, sandboxId: string): Promise<SandboxRecord | undefined> {
  const rows = await db.execute(
    sql`select id, session_id, created_by_id, merged_by_id, merge_commit, merged_at, discarded_at from sandboxes where id = ${sandboxId}`,
  );
  return (rows.rows as unknown as SandboxRecord[])[0];
}

export interface ReceiptRecord {
  seq: number;
  session_id: string;
  sandbox_id: string | null;
  audience: string;
  status: string;
  report: string;
  asks: unknown;
}

/** 一个会话的回执，按序号升序。asks 是 jsonb，读出来已经是数组；seq 是 bigserial，转成 int 才是数字。 */
export async function receiptRowsOf(db: Db, sessionId: string): Promise<ReceiptRecord[]> {
  const rows = await db.execute(
    sql`select seq::int as seq, session_id, sandbox_id, audience, status, report, asks from receipts where session_id = ${sessionId} order by seq`,
  );
  return rows.rows as unknown as ReceiptRecord[];
}

/** 建这个工程的人的编号（平台「替谁做的」要用一个真账号编号）。 */
export async function userIdOfProject(db: Db, projectId: string): Promise<string> {
  const rows = await db.execute(sql`select created_by_id from projects where id = ${projectId}`);
  const id = (rows.rows as unknown as Array<{ created_by_id: string }>)[0]?.created_by_id;
  if (id === undefined) throw new Error(`工程 ${projectId} 不在`);
  return id;
}

/** 沙盒表里有多少行（「什么都没落」的断言用）。 */
export async function sandboxCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from sandboxes`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}
