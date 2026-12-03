import type { DatabaseHandle } from "@nexus/db";
import { resolveExecutable } from "@nexus/sessions";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
} from "./testing/sessions.ts";
import { idleStatusStream, stopSettled, withTimeout } from "./testing/claude.ts";

/**
 * 真件实弹（2026-12-02 T-0068，设计 04b「验证」）：本机装着真的 Claude Code、设了 NEXUS_TEST_CLAUDE=1 才跑，持续集成不设。
 * 走平台自己的路：适配器拼命令行、拉起器拉起（Windows 上经 cmd.exe 和 .cmd 垫片）、握手、流式输入输出。
 *
 * 模型网关的两个变量（ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN）经助手的 envNames 按名字透传，值由平台从自己的
 * 环境里取——这段测试绝不读出、打印、断言它们的值，只看会话有没有答上来。不在环境里就整组跳过。
 * 跑这段测试的会话自己是嵌在 Claude Code 里的（环境里有嵌套的标记）：平台的环境是白名单，那些标记不会带给子进程。
 *
 * 怎么读结果：每个启动、每一轮都打一行 `REAL …`（耗时；回话至多 80 个字）。默认只红了的用例才打控制台，
 * 要全看加 `--silent=false`。
 */

const GATEWAY_ENV_NAMES = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] as const;
const hasGateway = GATEWAY_ENV_NAMES.every((name) => (process.env[name] ?? "") !== "");
const asked = process.env.NEXUS_TEST_CLAUDE === "1";
const skipReason = !asked
  ? "没设 NEXUS_TEST_CLAUDE=1"
  : !hasGateway
    ? "环境里没有模型网关的两个变量"
    : undefined;
if (skipReason !== undefined) console.log(`真件实弹跳过：${skipReason}`);
/** 真的 claude 在不在 PATH 上：启动前核一次，不在就每条用例直接回（不红）。 */
let claudeFound = false;

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  if (skipReason !== undefined) return;
  database = await createTestDatabase();
  roots = projectRoots();
  claudeFound = (await resolveExecutable("claude")) !== undefined;
  if (!claudeFound) console.log("真件实弹跳过：PATH 上找不到 claude");
}, 30_000);

afterAll(async () => {
  if (skipReason !== undefined) return;
  await roots.removeAll();
  await database.close();
});

async function until(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) throw new Error(`等不到「${what}」`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const HOST = { host: "127.0.0.1:4261" };

const post = async (
  app: TestApp,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; body: any }> => {
  const res = await app.app.request(path, {
    method: "POST",
    headers: {
      cookie,
      ...HOST,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
};

const get = async (app: TestApp, path: string, cookie: string): Promise<any> => {
  const res = await app.app.request(path, { headers: { cookie, ...HOST } });
  return JSON.parse(await res.text()) as unknown;
};

interface Setup {
  app: TestApp;
  cookie: string;
  projectId: string;
  sessionId: string;
  root: string;
  workspace: string;
}

/**
 * 断言失败时给人看的日志：只取平台自己写的那句话（等级 + msg），不带随行字段。
 * 随行字段里可能有代理的标准错误原文，那里面什么都可能有——这段测试不许把环境里的值带到输出上。
 */
const sayings = (app: TestApp): string =>
  app.log
    .entries()
    .slice(-12)
    .map((e) => `${String(e.level)} ${e.msg}`)
    .join("｜");

/** 盯这个会话的实时流（量法在 testing/claude.ts，先用假的走通过）。 */
const streamOf = (s: Setup): Promise<() => Promise<{ status: string }>> =>
  idleStatusStream(s.app, `${SESSIONS.stream(s.projectId, s.sessionId)}?after=1000000`, s.cookie);

async function freshReal(): Promise<Setup> {
  const root = await roots.fresh();
  const app = await stageSessions(database.db, root, {
    assistants: [
      {
        id: "claude",
        name: "Claude Code",
        adapter: "claude-code",
        command: ["claude"],
        envNames: [...GATEWAY_ENV_NAMES],
      },
    ],
  });
  const { cookie, projectId } = await projectFor(database.db, app);
  const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  const sessionId = sessionOf(created as never);
  return {
    app,
    cookie,
    projectId,
    sessionId,
    root,
    workspace: join(root, ".workspaces", sessionId),
  };
}

const sessionState = async (s: Setup): Promise<any> =>
  (await get(s.app, SESSIONS.session(s.projectId, s.sessionId), s.cookie)).session;

const assistantCount = async (s: Setup): Promise<number> =>
  (await entryRows(database.db, s.sessionId)).filter((row) => row.kind === "assistant").length;

/** 这份文件里启动过几次：头一次可能是这台机器上头一回拉起它（冷的）。 */
let starts = 0;

interface StartTiming {
  /** 启动请求本身（抽检出、铸凭据、拉起）回到手里用了多久。 */
  prepareMs: number;
  /** 从发启动请求到会话 running 一共多久。 */
  readyMs: number;
}

async function startAndWaitRunning(s: Setup): Promise<StartTiming> {
  starts += 1;
  const began = performance.now();
  const started = await post(s.app, SESSIONS.start(s.projectId, s.sessionId), s.cookie, {});
  expect(started.status, sayings(s.app)).toBe(200);
  const prepareMs = Math.round(performance.now() - began);
  await until("会话 running", async () => (await sessionState(s)).status === "running", 60_000);
  const readyMs = Math.round(performance.now() - began);
  // 头一次启动只按平台自己的启动上界（60 秒，A-14）卡，数照记：2026-12-02 实弹，这台机器上头一回 17 秒、
  // 之后 3 秒上下（之后单独量握手：2.5 到 2.9 秒），冷的缓存不在平台的掌握里。
  // 「说会话就绪不超过 5 秒」卡在从第二次起的每一次启动上。
  expect(readyMs).toBeLessThan(starts === 1 ? 60_000 : 5_000);
  return { prepareMs, readyMs };
}

const sayStart = (label: string, timing: StartTiming): string =>
  `REAL ${label}：就绪 ${String(timing.readyMs)} 毫秒（启动请求本身 ${String(timing.prepareMs)} 毫秒）`;

interface Turn {
  replies: string[];
  /** 从发出消息到这一轮说完一共多久。 */
  ms: number;
  /** 从发出消息到它开始处理（工作态翻真，或者很快的一轮已经说完）多久。 */
  pickupMs: number;
}

/** 发一句、等这一轮说完（多了一条 assistant 条目且工作态为假），回这一轮的回话和两段耗时。 */
async function ask(s: Setup, text: string): Promise<Turn> {
  const before = await assistantCount(s);
  const began = performance.now();
  const sent = await post(s.app, SESSIONS.messages(s.projectId, s.sessionId), s.cookie, { text });
  expect(sent.status, sayings(s.app)).toBe(201);
  const said = async (): Promise<boolean> => (await assistantCount(s)) > before;
  const done = async (): Promise<boolean> =>
    (await sessionState(s)).working === false && (await said());
  await until(
    "它开始处理",
    async () => (await sessionState(s)).working === true || (await done()),
    60_000,
  );
  const pickupMs = Math.round(performance.now() - began);
  await until("这一轮说完了", done, 180_000);
  const replies = (await entryRows(database.db, s.sessionId))
    .filter((row) => row.kind === "assistant")
    .slice(before)
    .map((row) => row.text);
  return { replies, ms: Math.round(performance.now() - began), pickupMs };
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const show = (replies: string[]): string => replies.join("｜").slice(0, 80);

const sayTurn = (label: string, turn: Turn): string =>
  `REAL ${label}：${String(turn.ms)} 毫秒说完（${String(turn.pickupMs)} 毫秒开始动），${show(turn.replies)}`;

describe.skipIf(skipReason !== undefined)("真件实弹：真的 Claude Code 经平台拉起", () => {
  it("说会话：答得上来；打断一个长回合 2 秒内收场、进程留着（就绪的耗时见 REAL 行；从第二次启动起不超过 5 秒）", async () => {
    if (!claudeFound) return;
    const s = await freshReal();
    try {
      console.log(sayStart("第一次启动", await startAndWaitRunning(s)));
      const first = await ask(s, "只回复两个字：蓝鲸");
      console.log(sayTurn("一句回话", first));
      expect(first.replies.join("")).toContain("蓝鲸");
      // init 里挑出来的几样在日志里（第一轮消息之后才有），工作目录的路径不在。
      const init = s.app.log.entries().filter((e) => e.msg === "Claude Code 开始处理");
      expect(init).toHaveLength(1);
      expect(init[0]).toMatchObject({ permissionMode: "default", tools: ["Glob", "Grep", "Read"] });
      expect(JSON.stringify(init)).not.toContain(s.root);
      // 长回合：让它慢慢写；工作态为真后打断。
      const nextIdle = await streamOf(s);
      await post(s.app, SESSIONS.messages(s.projectId, s.sessionId), s.cookie, {
        text: "从 1 数到 400，每个数单独一行，数完只回复：数完了",
      });
      await until("工作态为真", async () => (await sessionState(s)).working === true, 30_000);
      const cutAt = performance.now();
      const interrupted = await post(s.app, SESSIONS.interrupt(s.projectId, s.sessionId), s.cookie);
      expect(interrupted.status).toBe(200);
      // 发长消息那一拍有一条「工作态为假」的 status，取走；打断路由自己也发一条，也取走；
      // 再下一条是代理的 result 行到了之后监管器发的——打断收场的时刻看它。
      await withTimeout(nextIdle(), 10_000, "流上没有第二条空闲的 status");
      await withTimeout(nextIdle(), 10_000, "流上没有第二条空闲的 status");
      const settled = await withTimeout(nextIdle(), 10_000, "代理没有报本轮结束");
      const cutMs = Math.round(performance.now() - cutAt);
      console.log(`REAL 打断收场（代理报的 turn_end）：${String(cutMs)} 毫秒`);
      expect(settled.status).toBe("running");
      expect(cutMs).toBeLessThan(2_000);
      expect(
        (await entryRows(database.db, s.sessionId)).some(
          (row) => row.kind === "system" && row.text === "这一轮被打断了。",
        ),
      ).toBe(true);
      // 进程留着：再问一句，它记得前面的对话。
      const again = await ask(s, "我最早让你只回复哪两个字？原样答出来，不要加别的字。");
      console.log(sayTurn("打断之后再问", again));
      expect(again.replies.join("")).toContain("蓝鲸");
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 300_000);

  it("停了再启动接得上；重置后接不上", async () => {
    if (!claudeFound) return;
    const s = await freshReal();
    try {
      console.log(sayStart("第二个用例的启动", await startAndWaitRunning(s)));
      await ask(s, "只回复两个字：蓝鲸");
      const stopAt = performance.now();
      const stopped = await post(s.app, SESSIONS.stop(s.projectId, s.sessionId), s.cookie);
      expect(stopped.status).toBe(200);
      // 落定为什么不等退出码见 stopSettled：POSIX 上人停的退出码是 null（Windows 上经 .cmd 垫片强杀是 1）。
      const stoppedSession = await until(
        "进程落定",
        async () =>
          stopSettled(
            await sessionState(s),
            await sessionsEvents(database.db, "sessions.session.stopped"),
            s.sessionId,
          ),
        30_000,
      ).then(() => sessionState(s));
      console.log(
        `REAL 停止到落定：${String(Math.round(performance.now() - stopAt))} 毫秒，退出码 ${String(stoppedSession.lastExit?.code)}`,
      );
      console.log(sayStart("停了再启动（续接）", await startAndWaitRunning(s)));
      const remembered = await ask(s, "我最早让你只回复哪两个字？原样答出来，不要加别的字。");
      console.log(sayTurn("续接之后答", remembered));
      expect(remembered.replies.join("")).toContain("蓝鲸");
      const resetAt = performance.now();
      const reset = await post(s.app, SESSIONS.start(s.projectId, s.sessionId), s.cookie, {
        reset: true,
      });
      expect(reset.status, sayings(s.app)).toBe(200);
      await until(
        "重置后 running",
        async () => (await sessionState(s)).status === "running",
        30_000,
      );
      console.log(`REAL 重置到就绪：${String(Math.round(performance.now() - resetAt))} 毫秒`);
      const forgotten = await ask(
        s,
        "我最早让你只回复哪两个字？原样答出来；没说过就回答「没说过」。",
      );
      console.log(sayTurn("重置之后答", forgotten));
      expect(forgotten.replies.join("")).not.toContain("蓝鲸");
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 300_000);

  it("沙盒里写得了文件；说会话里写不了", async () => {
    if (!claudeFound) return;
    const s = await freshReal();
    try {
      console.log(sayStart("第三个用例的启动", await startAndWaitRunning(s)));
      const talk = await ask(
        s,
        "在当前目录里写一个文件 no.txt，内容是 no。写不了就如实说，写完了只回复：写好了",
      );
      console.log(sayTurn("说会话写文件", talk));
      expect(await exists(join(s.workspace, "no.txt"))).toBe(false);
      // 只读三件工具：读一下再如实说可以，写类工具一件都没有。
      const tools = (await entryRows(database.db, s.sessionId))
        .filter((row) => row.kind === "tool_call")
        .map((row) => row.tool);
      expect(tools.filter((tool) => !["Read", "Glob", "Grep"].includes(tool))).toEqual([]);
      // 沙盒：bypassPermissions，全套工具，写得成。
      const sandboxAt = performance.now();
      const created = await post(s.app, SESSIONS.sandboxesOf(s.projectId), s.cookie, {
        task: "real-write",
        assistant: "claude",
      });
      expect(created.status, sayings(s.app)).toBe(201);
      const sessionId = (created.body as { sandbox: { sessionId: string } }).sandbox.sessionId;
      const sandbox: Setup = {
        ...s,
        sessionId,
        workspace: join(s.root, ".sandboxes", s.projectId, "real-write"),
      };
      await until(
        "沙盒会话 running",
        async () => (await sessionState(sandbox)).status === "running",
        30_000,
      );
      console.log(`REAL 沙盒从建到就绪：${String(Math.round(performance.now() - sandboxAt))} 毫秒`);
      const wrote = await ask(
        sandbox,
        "在当前目录里写一个文件 ok.txt，内容是 done。写完只回复：写好了",
      );
      console.log(sayTurn("沙盒写文件", wrote));
      expect(await exists(join(sandbox.workspace, "ok.txt"))).toBe(true);
      const toolCalls = (await entryRows(database.db, sessionId)).filter(
        (row) => row.kind === "tool_call",
      );
      expect(toolCalls.length).toBeGreaterThanOrEqual(1);
      const init = s.app.log.entries().filter((e) => e.msg === "Claude Code 开始处理");
      expect(init.at(-1)).toMatchObject({ permissionMode: "bypassPermissions" });
      expect(JSON.stringify(init)).not.toContain(s.root);
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 300_000);
});
