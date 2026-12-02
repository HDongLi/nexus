import type { DatabaseHandle } from "@nexus/db";
import { createGitBackend, type GitBackend, type GitBackendProcess } from "@nexus/projects";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bearer, createToken, listenOnLoopback } from "./testing/git-stage.ts";
import { ECHO_STUB, FLOOD_STUB, TREE_STUB, nodeBackend, stubPids } from "./testing/git-stubs.ts";
import { rawRequest } from "./testing/raw-http.ts";
import { boot, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { clearProjects, eventuallyDead, seedProject, signIn } from "./testing/projects.ts";

/**
 * 起进程的执行器（设计 07「收进程」四件注意事项、规格 GA-15、GA-18、GA-20，2026-12-02）：可执行文件换成 node 的桩。
 * 请求体灌完标准输入要结束；收进程连树收（Windows 上 git.exe 套着 git-http-backend.exe 同理）；
 * 标准错误写满管道也不卡；可执行文件不存在时端点回 500、记日志。
 */

const KIB = 1024;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const chunk = (size: number): Uint8Array => new Uint8Array(size);
const CGI_HEAD = "Content-Type: application/x-stub\r\n\r\n";

let room: string;
let database: DatabaseHandle;

beforeAll(async () => {
  room = await mkdtemp(join(tmpdir(), "nexus-git-backend-"));
  database = await createTestDatabase();
});

afterAll(async () => {
  await rm(room, { recursive: true, force: true });
  await database.close();
});

beforeEach(async () => {
  await clearProjects(database.db);
});

/** 起一个桩，等它把自己的进程号写出来（它起好了才写得出来）。 */
async function started(backend: GitBackend, pidFile: string, pids = 1): Promise<GitBackendProcess> {
  const proc = await backend.start(["http-backend"], { env: { STUB_PID_FILE: pidFile } });
  await waitPids(pidFile, pids);
  return proc;
}

async function waitPids(pidFile: string, count: number): Promise<number[]> {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const pids = await stubPids(pidFile);
    if (pids.length >= count) return pids;
    if (performance.now() > deadline)
      throw new Error(`桩没有写出 ${String(count)} 个进程号：${pids.join(",")}`);
    await sleep(20);
  }
}

let echoCounter = 0;

/** 起一个回显的桩：每个桩一个进程号文件，免得互相追加。 */
function echo(): Promise<GitBackendProcess> {
  echoCounter += 1;
  const backend = nodeBackend(ECHO_STUB, {
    STUB_PID_FILE: join(room, `echo-${String(echoCounter)}.pids`),
  });
  return backend.start(["http-backend"], { env: {} });
}

describe("请求体灌完，标准输入要结束（设计 07 第 1 条）", () => {
  it("桩读到标准输入结束才退出：一块一块写、写完关上，它就退出；回显一字节不少", async () => {
    const proc = await echo();
    const writer = proc.stdin.getWriter();
    const body = [chunk(64 * KIB), chunk(64 * KIB), chunk(1000)];
    // 先写完再读：执行器不要求两头同时进行
    for (const piece of body) await writer.write(piece);
    await writer.close();
    const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
    expect(text(out)).toBe(CGI_HEAD + "\0".repeat(64 * KIB * 2 + 1000) + "\nEOF");
    expect(await proc.exited).toEqual({ code: 0, killed: false });
  });

  it("GET 没有请求体：一起来就关标准输入，桩照样退出", async () => {
    const proc = await echo();
    await proc.stdin.getWriter().close();
    expect(text(new Uint8Array(await new Response(proc.stdout).arrayBuffer()))).toBe(
      CGI_HEAD + "\nEOF",
    );
    expect(await proc.exited).toEqual({ code: 0, killed: false });
  });
});

describe("收进程连树收（规格 GA-18，设计 07 第 2 条）", () => {
  it("桩另起了一个睡着的子进程：kill() 之后两个都不在；exited 落定为「我们结束的」；再 kill 一次不抛", async () => {
    const pidFile = join(room, "tree.pids");
    const backend = nodeBackend(TREE_STUB);
    const proc = await started(backend, pidFile, 2);
    const pids = await waitPids(pidFile, 2);
    expect(proc.pid).toBe(pids[0]);
    proc.kill();
    // Windows 上 taskkill /F 结束的进程退出码是 1，POSIX 上被信号结束是 null：只认「是我们结束的」。
    expect(await proc.exited).toMatchObject({ killed: true });
    for (const pid of pids) await eventuallyDead(pid, 5_000);
    proc.kill();
  });

  it("桩自己退了之后再 kill()：不抛，exited 照旧是它自己的退出码", async () => {
    const proc = await echo();
    await proc.stdin.getWriter().close();
    await proc.exited;
    proc.kill();
    expect(await proc.exited).toEqual({ code: 0, killed: false });
  });
});

describe("经端点（规格 GA-20、GA-18）", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(room, "root-"));
  });

  /** 装一个起在回环上的服务：执行器换成给的；工程直接种进表。 */
  async function stage(backend: GitBackend): Promise<{
    api: TestApp;
    auth: Record<string, string>;
    port: number;
    close(): Promise<void>;
  }> {
    const api = await boot({
      db: database.db,
      projectsRoot: root,
      projects: { gitEndpoint: { backend } },
    });
    const alice = await signIn(database.db, api.app, "alice");
    const token: string = (await createToken(api.app, alice.cookie, "laptop")).secret;
    await seedProject(database.db, { slug: "alpha", createdById: alice.user.id }, root);
    const listener = await listenOnLoopback(api.app);
    return {
      api,
      auth: bearer(token),
      port: listener.port,
      close: () => listener.close(),
    };
  }

  const post = (port: number, auth: Record<string, string>) =>
    rawRequest({
      port,
      method: "POST",
      path: "/git/alpha.git/git-upload-pack",
      headers: { ...auth, "content-type": "application/x-git-upload-pack-request" },
      chunks: [chunk(KIB)],
    });

  it("桩往标准错误写了 256 KiB（远超管道容量）：不被卡住，照常回 200 和它的正文", async () => {
    const s = await stage(nodeBackend(FLOOD_STUB, { STUB_PID_FILE: join(root, "flood.pids") }));
    try {
      const reply = await post(s.port, s.auth);
      expect(reply.error).toBeUndefined();
      expect(reply.status).toBe(200);
      expect(reply.headers.get("content-type")).toBe("application/x-flood");
      expect(reply.text).toBe("flooded\n");
    } finally {
      await s.close();
    }
  });

  it("可执行文件不存在：500 internal_error，正文不带路径，日志里有同一请求号的「Git 端点起不了进程」", async () => {
    const s = await stage(createGitBackend({ executable: "no-such-nexus-git-backend" }));
    try {
      const reply = await post(s.port, s.auth);
      expect(reply.status).toBe(500);
      expect(reply.text).toContain("internal_error");
      expect(reply.text ?? "").not.toContain("ENOENT");
      const requestId = reply.headers.get("x-request-id") ?? "";
      const lines = s.api.log
        .entries()
        .filter((entry) => entry.requestId === requestId && entry.msg === "Git 端点起不了进程");
      expect(lines.length).toBe(1);
      expect(String((lines[0]?.err as { code?: string } | undefined)?.code)).toBe("ENOENT");
    } finally {
      await s.close();
    }
  });
});

// 执行器交出来的是字节流，不是字符串：零字节、255 都原样。
describe("标准输出是字节流", () => {
  it("回显的 0、255、换行、回车原样是这四个字节（不是字符串、不被解码）", async () => {
    const proc = await echo();
    const writer = proc.stdin.getWriter();
    await writer.write(new Uint8Array([0, 255, 10, 13]));
    await writer.close();
    const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
    await proc.exited;
    expect(Array.from(out.slice(CGI_HEAD.length, CGI_HEAD.length + 4))).toEqual([0, 255, 10, 13]);
  });
});
