import type { DatabaseHandle } from "@nexus/db";
import {
  buildAgentEnv,
  createSpawnLauncher,
  type LaunchedProcess,
  resolveLaunchCommand,
} from "@nexus/sessions";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  leaksPath,
  projectFor,
  sessionOf,
  stageSessions,
  type StageOptions,
} from "./testing/sessions.ts";

/**
 * 拉起器补的两处（2026-12-02 T-0068，设计 04b 待裁点 13）：
 *   ① 挂 error 监听（T-0067 落的）：可执行文件拉不起来时会话按进程退出收场、后端不挂；
 *   ② Windows 上 .cmd 垫片经 cmd.exe /d /c 拉起：空串和带空格的参数原样到达（实测记录 L 的那几个样本）。
 * 起真进程、进程内的库加真迁移；.cmd 的两条只在 Windows 上跑（别的平台没有 cmd.exe）。
 */

const WIN32 = process.platform === "win32";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let scratch: string;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  scratch = await mkdtemp(join(tmpdir(), "nexus-launcher-"));
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
  await rm(scratch, { recursive: true, force: true });
});

async function until(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) throw new Error(`等不到「${what}」`);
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

const get = async (app: TestApp, path: string, cookie: string): Promise<any> => {
  const res = await app.app.request(path, { headers: { cookie, host: "127.0.0.1:4261" } });
  return JSON.parse(await res.text()) as unknown;
};

/** 装一个应用、建一个工程和主会话，返回全套。 */
async function freshMain(options: StageOptions): Promise<{
  app: TestApp;
  cookie: string;
  projectId: string;
  sessionId: string;
  root: string;
}> {
  const root = await roots.fresh();
  const app = await stageSessions(database.db, root, options);
  const { cookie, projectId } = await projectFor(database.db, app);
  const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  return { app, cookie, projectId, sessionId: sessionOf(created as never), root };
}

const sessionOfId = async (
  app: TestApp,
  s: { cookie: string; projectId: string; sessionId: string },
) =>
  (await get(app, SESSIONS.session(s.projectId, s.sessionId), s.cookie)) as {
    session: { status: string; lastExit: { code: number | null; reason: string } | null };
  };

describe("拉起器：拉不起来的时候", () => {
  it("可执行文件不存在：会话按进程退出收场（exited、退出码 null），后端不挂；底层原因只进日志", async () => {
    // 先让可用性核对把「找得到」缓存下来（60 秒缓存），再把它删掉：启动才会走到拉起器。
    const gonePath = join(scratch, `gone-${String(Date.now())}`);
    await writeFile(gonePath, "", "utf8");
    const setup = await freshMain({
      assistants: [{ id: "gone", name: "装丢了", command: [gonePath] }],
    });
    try {
      const listed = (await get(setup.app, SESSIONS.assistants, setup.cookie)) as {
        assistants: Array<{ id: string; available: boolean }>;
      };
      expect(listed.assistants.find((a) => a.id === "gone")?.available).toBe(true);
      await rm(gonePath);
      const started = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      expect(started.status, dumpWarnings(setup.app)).toBe(200);
      await until("会话按 exited 收场", async () => {
        const { session } = await sessionOfId(setup.app, setup);
        return session.status === "stopped" && session.lastExit?.reason === "exited";
      });
      const { session } = await sessionOfId(setup.app, setup);
      expect(session.lastExit?.code).toBeNull();
      // 后端没有挂：之后的请求照常回。
      const health = await get(setup.app, "/api/v1/system/health", setup.cookie);
      expect(health).toBeTruthy();
      expect(
        ((await get(setup.app, SESSIONS.assistants, setup.cookie)) as { assistants: unknown[] })
          .assistants.length,
      ).toBe(1);
      // 底层原因连同会话编号在日志里，不在任何回应里（A-06）。
      const warned = setup.app.log.entries().filter((e) => e.msg === "代理进程拉不起来");
      expect(warned.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(warned)).toContain(setup.sessionId);
      expect(JSON.stringify(warned)).toMatch(/ENOENT|EACCES|EFTYPE/);
      expect(leaksPath(JSON.stringify(session), setup.root)).toBe(false);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});

/** 一个照线协议说话、把收到的参数原样交回来的脚本：ready 一行，text 一行（内容是参数的 JSON）。 */
async function writeArgPrinter(dir: string, name: string): Promise<string> {
  const script = join(dir, `${name}.mjs`);
  await writeFile(
    script,
    [
      'import { createInterface } from "node:readline";',
      'const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");',
      'send({ type: "ready" });',
      'send({ type: "text", text: JSON.stringify(process.argv.slice(2)) });',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      "  let command; try { command = JSON.parse(line); } catch { return; }",
      '  if (command.type === "message") { send({ type: "turn_start" }); send({ type: "text", text: "收到" }); send({ type: "turn_end" }); }',
      '  if (command.type === "interrupt") send({ type: "turn_end" });',
      "});",
      'process.stdin.on("end", () => process.exit(0));',
      "",
    ].join("\n"),
    "utf8",
  );
  return WIN32 ? writeCmd(dir, name, script) : script;
}

/** 和 npm 的垫片同构的 .cmd：只许 ASCII、CRLF。 */
async function writeCmd(dir: string, name: string, script: string): Promise<string> {
  const path = join(dir, `${name}.cmd`);
  await writeFile(path, `@"${process.execPath}" "${script}" %*\r\n`, "latin1");
  return path;
}

/** 等进程交出前 n 行标准输出。 */
function collectLines(proc: LaunchedProcess, count: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const lines: string[] = [];
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`只等到 ${String(lines.length)} 行`)), 15_000);
    proc.stdout?.on("data", (chunk: Uint8Array) => {
      buffer += new TextDecoder().decode(chunk, { stream: true });
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index < 0) break;
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (lines.length >= count) {
          clearTimeout(timer);
          resolve(lines);
          break;
        }
      }
    });
  });
}

/** 请它退，等退出回调（只调一次）。 */
function exitOf(proc: LaunchedProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("进程 15 秒内没有退出")), 15_000);
    proc.onExit((code) => {
      clearTimeout(timer);
      resolve(code);
    });
    proc.requestExit();
  });
}

const ENV = buildAgentEnv({
  sessionId: "",
  credential: "",
  apiBase: "",
  assistant: { env: {}, envNames: [] },
});

describe("Windows 上的 .cmd 垫片", () => {
  it.skipIf(!WIN32)(
    "经 cmd.exe /d /c 拉得起：空串、空格、双引号、& < > % ^ ( ) 都原样到达（实测记录 L）",
    async () => {
      const cmd = await writeArgPrinter(scratch, "print args");
      const args = [
        "",
        "两个 空格 的词",
        'say "hi" now',
        "a & b < c > d",
        "100% done",
        "a ^ b (c)",
        "--setting-sources",
        "",
      ];
      const proc = createSpawnLauncher()({ command: [cmd, ...args], env: ENV, cwd: scratch });
      const events = (await collectLines(proc, 2)).map(
        (line) => JSON.parse(line) as { type: string; text?: string },
      );
      expect(events[0]).toEqual({ type: "ready" });
      expect(JSON.parse(events[1]?.text ?? "null")).toEqual(args);
      // 请退：整棵树一起收（直系是 cmd.exe，垫片拉起的 node 也走）；强杀的退出码是个数，不是「拉不起来」的 null。
      const code = await exitOf(proc);
      expect(code).not.toBeNull();
    },
    30_000,
  );

  it.skipIf(!WIN32)(
    "bare 名字经 PATH 和 PATHEXT 解析成 .cmd；会话用它当助手：就绪、参数到达、停得掉",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "nexus-launcher-bare-"));
      await writeArgPrinter(dir, "bare-talk");
      const savedPath = process.env.PATH;
      process.env.PATH = `${dir}${savedPath === undefined ? "" : `;${savedPath}`}`;
      try {
        // PATHEXT 里写的是大写的 .CMD：解析出来的全路径照它的写法（文件系统不分大小写）。
        const resolved = await resolveLaunchCommand(["bare-talk", "x"]);
        expect(resolved.length).toBe(2);
        expect(String(resolved[0]).toLowerCase()).toBe(join(dir, "bare-talk.cmd").toLowerCase());
        expect(String(resolved[1])).toBe("x");
        // 带路径分隔符的、别的平台的、解析不出来的：原样交回。
        expect(await resolveLaunchCommand(["C:\\no-such-dir\\thing"])).toEqual([
          "C:\\no-such-dir\\thing",
        ]);
        const setup = await freshMain({
          assistants: [{ id: "talk", name: "垫片", command: ["bare-talk", "带 空格 的词"] }],
        });
        try {
          const started = await post(
            setup.app,
            SESSIONS.start(setup.projectId, setup.sessionId),
            setup.cookie,
            {},
          );
          expect(started.status, dumpWarnings(setup.app)).toBe(200);
          await until(
            "会话 running",
            async () => (await sessionOfId(setup.app, setup)).session.status === "running",
          );
          await until("参数到达（轨迹里那条 text）", async () => {
            const rows = await entryRows(database.db, setup.sessionId);
            return rows.some(
              (row) => row.kind === "assistant" && row.text.includes("带 空格 的词"),
            );
          });
          const echoed = (await entryRows(database.db, setup.sessionId)).find(
            (row) => row.kind === "assistant",
          );
          expect(JSON.parse(echoed?.text ?? "null")).toEqual(["带 空格 的词"]);
          await post(setup.app, SESSIONS.stop(setup.projectId, setup.sessionId), setup.cookie);
          await until("会话 stopped（人停的）", async () => {
            const { session } = await sessionOfId(setup.app, setup);
            return session.status === "stopped" && session.lastExit?.reason === "person";
          });
        } finally {
          await setup.app.sessions.service.shutdown();
        }
      } finally {
        process.env.PATH = savedPath;
        await rm(dir, { recursive: true, force: true });
      }
    },
    40_000,
  );
});
