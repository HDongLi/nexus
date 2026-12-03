import type { DatabaseHandle } from "@nexus/db";
import type { ProcessLauncher } from "@nexus/sessions";
import { PassThrough } from "node:stream";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 停止一个还没就绪的会话（2026-12-03 T-0108）：代理在被请退之前就把「就绪」那一行写进了管道、平台晚一步才读到。
 * 停止路由已经回 200、状态已经落成 stopped，这个迟到的就绪原先把状态写回 running、多发一条
 * sessions.session.started、排队的消息投给一个正在死的进程，聊天位配额要到进程退出被处理才让出来
 * （持续集成 #111 实弹：配额用例「停一个再开」得到 409；同一份源码在 Linux 上连跑 10 遍红 2 遍）。
 *
 * 这里不靠碰运气：拉起器换成脚本桩（testing/sessions.ts 的 hangingLauncher 同一款，多了两下手柄），
 * 进程哪一刻报就绪、哪一刻退出都由用例决定，「停止已回 200、进程还没退出」的窗口要多长有多长。
 * 没有给假助手加 FAKE_MODE：真拉起器的请退在 Windows 上是直接落（shared.ts 的 LaunchedProcess.requestExit），
 * 假助手没有机会「收到退出请求再写就绪」，那一档在本机永远演不出来；桩走的是同一条 applyAgentEvent。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

/** 一个脚本桩进程：平台读到什么、它哪一刻退出，都由用例拨。 */
interface ScriptedProcess {
  /** 平台写进代理标准输入的行（投递的消息、打断）。 */
  readonly stdin: readonly string[];
  /** 代理往标准输出写一行（平台按 NDJSON 一行一个事件读）。 */
  say(line: string): void;
  /** 进程退出：触发平台的退出回调，只算一次。 */
  exit(code: number | null): void;
}

function scriptedLauncher(): { launcher: ProcessLauncher; processes: ScriptedProcess[] } {
  const processes: ScriptedProcess[] = [];
  return {
    processes,
    launcher: () => {
      const stdout = new PassThrough();
      const exits: Array<(code: number | null) => void> = [];
      const stdin: string[] = [];
      let gone = false;
      const scripted: ScriptedProcess = {
        stdin,
        say: (line) => stdout.write(`${line}\n`),
        exit: (code) => {
          if (gone) return;
          gone = true;
          for (const callback of exits.splice(0)) callback(code);
        },
      };
      processes.push(scripted);
      return {
        pid: 4_100_000 + processes.length,
        stdout,
        stderr: null,
        writeLine: (line) => {
          stdin.push(line);
        },
        onExit: (callback) => {
          exits.push(callback);
        },
        // 请退不等于退出：真进程收到 SIGTERM 可能要过一会儿才死（A-17 的 10 秒宽限就是为它留的）。
        // 这里由用例决定它哪一刻退出。
        requestExit: () => undefined,
        forceKill: async () => {
          scripted.exit(137);
        },
      };
    },
  };
}

/** 等一个条件成立；超时把最近的事件摊开（证据先行）。 */
async function until(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) {
      throw new Error(
        `等不到「${what}」；最近的事件：${JSON.stringify(await sessionsEvents(database.db)).slice(-600)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

const post = async (
  app: TestApp,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; body: any; requestId: string }> => {
  const res = await app.app.request(path, {
    method: "POST",
    headers: {
      cookie,
      host: "127.0.0.1:4261",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    requestId: res.headers.get("x-request-id") ?? "",
  };
};

/** 按编号读会话时接口回的那一份里，这个文件用得到的几列。 */
interface SessionView {
  status: string;
  working: boolean;
  lastExit: { reason: string | null; code: number | null } | null;
}

const credentialCount = async (sessionId: string): Promise<number> => {
  const rows = await database.db.execute(
    sql`select count(*)::int as n from session_credentials where session_id = ${sessionId}`,
  );
  return Number((rows.rows as Array<{ n: number }>)[0]?.n ?? 0);
};

/** 这个会话的某一种会话事件（subject 是会话编号），按写入次序。 */
const eventsOf = async (sessionId: string, type: string) =>
  (await sessionsEvents(database.db, type)).filter((row) => row.subject === sessionId);

/** 装一个应用、建一个工程；上限 1 个聊天位：有一个位在跑，第二个就开不出来。 */
async function freshProject(launcher: ProcessLauncher): Promise<{
  app: TestApp;
  cookie: string;
  projectId: string;
  chat: (name: string) => Promise<string>;
  view: (sessionId: string) => Promise<SessionView>;
}> {
  const root = await roots.fresh();
  const app = await stageSessions(database.db, root, { chatQuota: 1, launcher });
  const { cookie, projectId } = await projectFor(database.db, app);
  return {
    app,
    cookie,
    projectId,
    chat: async (name) => {
      const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, {
        kind: "chat",
        name,
      });
      expect(created.status, dumpWarnings(app)).toBe(201);
      return sessionOf(created as never);
    },
    view: async (sessionId) =>
      (
        (await (
          await app.app.request(SESSIONS.session(projectId, sessionId), {
            headers: { cookie, host: "127.0.0.1:4261" },
          })
        ).json()) as { session: SessionView }
      ).session,
  };
}

/**
 * 让一条迟到的行「处理完了」的记号：在它后面再写一段话，两行走同一条链、先来后到，
 * 那段话落表的时候前一条一定处理完了。就绪迟到的那一幕里，这段话也是「轨迹条目照记」的证人。
 */
const LATE_TEXT = "迟到的一句话";
const waitLateText = (sessionId: string): Promise<void> =>
  until("迟到的那段落表（排在它前面的那一条已处理完）", async () =>
    (await entryRows(database.db, sessionId)).some(
      (row) => row.kind === "assistant" && row.text === LATE_TEXT,
    ),
  );

describe("停止还没就绪的会话：迟到的就绪不把状态写回在跑（T-0108）", () => {
  it("停止已回 200、进程还没退出时才读到就绪：窗口里状态始终 stopped、没有新的 started、配额让出来了；进程退出后原因是人停的、凭据作废", async () => {
    const scripted = scriptedLauncher();
    const setup = await freshProject(scripted.launcher);
    try {
      const first = await setup.chat("slot-1");
      // 启动：进程起来了、还没就绪（starting）。
      const started = await post(
        setup.app,
        SESSIONS.start(setup.projectId, first),
        setup.cookie,
        {},
      );
      expect(started.status, dumpWarnings(setup.app)).toBe(200);
      expect((await setup.view(first)).status).toBe("starting");
      expect(scripted.processes).toHaveLength(1);
      const firstProc = scripted.processes[0] as ScriptedProcess;
      // 停止：200，回应里的会话就是 stopped（A-17）。
      const stopped = await post(setup.app, SESSIONS.stop(setup.projectId, first), setup.cookie);
      expect(stopped.status).toBe(200);
      expect((stopped.body as { session: SessionView }).session.status).toBe("stopped");
      // 窗口：进程收到了请退、还没退出（桩没被触发）。这时才读到就绪——它是在被请退之前写进管道的。
      firstProc.say('{"type":"ready"}');
      firstProc.say(`{"type":"text","text":"${LATE_TEXT}"}`);
      await waitLateText(first);
      const second = await setup.chat("slot-2");
      // 窗口里的三件事一起断言：红了就把三件一起摊开。
      const statuses: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await setup.view(first)).status);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const inWindow = {
        statuses,
        started: (await eventsOf(first, "sessions.session.started")).length,
        secondStart: (
          await post(setup.app, SESSIONS.start(setup.projectId, second), setup.cookie, {})
        ).status,
      };
      expect(inWindow, dumpWarnings(setup.app)).toEqual({
        statuses: ["stopped", "stopped", "stopped", "stopped", "stopped"],
        started: 0,
        secondStart: 200,
      });
      // 进程退出之后：收场照常——stopped、原因是人停的、凭据作废（A-25）、stopped 事件一条。
      expect(await credentialCount(first)).toBe(1);
      firstProc.exit(0);
      await until("人停的 stopped 事件", async () =>
        (await eventsOf(first, "sessions.session.stopped")).some(
          (row) => row.payload.reason === "person",
        ),
      );
      const settled = await setup.view(first);
      expect(settled.status).toBe("stopped");
      expect(settled.lastExit?.reason).toBe("person");
      expect(await credentialCount(first)).toBe(0);
      expect(await eventsOf(first, "sessions.session.started")).toHaveLength(0);
    } finally {
      for (const proc of scripted.processes) proc.exit(0);
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);

  it("就绪之后停：迟到的「开始处理」不把已停的会话翻成在工作；「本轮结束」照旧放行", async () => {
    const scripted = scriptedLauncher();
    const setup = await freshProject(scripted.launcher);
    try {
      const slot = await setup.chat("slot-1");
      expect(
        (await post(setup.app, SESSIONS.start(setup.projectId, slot), setup.cookie, {})).status,
        dumpWarnings(setup.app),
      ).toBe(200);
      const proc = scripted.processes[0] as ScriptedProcess;
      proc.say('{"type":"ready"}');
      await until("会话 running", async () => (await setup.view(slot)).status === "running");
      proc.say('{"type":"turn_start"}');
      await until("工作态为真", async () => (await setup.view(slot)).working === true);
      // 停止：状态立刻 stopped；工作态按 A-16 等代理报本轮结束或进程结束才翻假，此刻还是真。
      const stopped = await post(setup.app, SESSIONS.stop(setup.projectId, slot), setup.cookie);
      expect(stopped.status).toBe(200);
      expect((await setup.view(slot)).status).toBe("stopped");
      // 迟到的「本轮结束」放行：它只把工作态翻假，和收场写的同一个方向。
      proc.say('{"type":"turn_end"}');
      proc.say(`{"type":"text","text":"${LATE_TEXT}"}`);
      await waitLateText(slot);
      const afterEnd = await setup.view(slot);
      expect(afterEnd.status, dumpWarnings(setup.app)).toBe("stopped");
      expect(afterEnd.working).toBe(false);
      // 迟到的「开始处理」挡住：会话已停，不再翻成在工作。
      proc.say('{"type":"turn_start"}');
      proc.say('{"type":"text","text":"更迟的一句话"}');
      await until("更迟的那段落表", async () =>
        (await entryRows(database.db, slot)).some(
          (row) => row.kind === "assistant" && row.text === "更迟的一句话",
        ),
      );
      const afterStart = await setup.view(slot);
      expect(afterStart.status, dumpWarnings(setup.app)).toBe("stopped");
      expect(afterStart.working).toBe(false);
      // 进程退出：started 自始至终只有就绪那一条。
      proc.exit(0);
      await until("人停的 stopped 事件", async () =>
        (await eventsOf(slot, "sessions.session.stopped")).some(
          (row) => row.payload.reason === "person",
        ),
      );
      expect(await eventsOf(slot, "sessions.session.started")).toHaveLength(1);
      expect(
        (await entryRows(database.db, slot)).some((row) => row.text.includes("没有做完")),
      ).toBe(false);
    } finally {
      for (const each of scripted.processes) each.exit(0);
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});
