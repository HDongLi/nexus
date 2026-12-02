import type { DatabaseHandle } from "@nexus/db";
import type { GitLimits } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codeOf, rawRequest, span, type RawReply, type RawOptions } from "./testing/raw-http.ts";
import {
  alive,
  bearer,
  clearTokens,
  createToken,
  gitCall,
  gitHttp,
  listenOnLoopback,
  type Token,
} from "./testing/git-stage.ts";
import {
  ECHO_STUB,
  FAIL_STUB,
  SLOW_REPLY_STUB,
  SLEEP_STUB,
  nodeBackend,
  stubPids,
  throwingTimers,
} from "./testing/git-stubs.ts";
import { boot, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import {
  clearProjects,
  createdId,
  create,
  eventuallyDead,
  HEAVY,
  leaksPath,
  projectRoots,
  projectsEvents,
  seedProject,
  signIn,
  type Roots,
} from "./testing/projects.ts";

/**
 * 流式、两个上限、不留永生进程、失败不出服务器路径（规格 GA-15 到 GA-20、GA-22，2026-12-02）。
 * http-backend 换成 node 桩，客户端是 node:http 的原始请求：`app.request()` 造不出「发一半就断开」和慢发，
 * 也拿不到「第一块什么时候到」。桩把自己的进程号写进文件，测试据此验「进程已结束」。
 */

let database: DatabaseHandle;
let roots: Roots;
/** 起过的桩的进程号文件：最后一个用例拿它验「各个桩进程都已结束」。 */
const pidFiles: string[] = [];
/** 起过几次桩：最后一个用例拿它对数（文件数应当一次不少）。 */
let rigs = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
});

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearProjects(database.db);
  await clearTokens(database.db);
});

const SLUG = "alpha";
const BASE = `/git/${SLUG}.git`;
const RECEIVE = `${BASE}/git-receive-pack`;
const PUSHED = "projects.git.pushed";
const KIB = 1024;
const MIB = 1024 * KIB;
const ONE_MIB: GitLimits = { maxBodyBytes: MIB, timeoutMs: 600_000 };
/** 等一下：事件在响应之后写，给它一点时间，好让「不该写的」有机会露出马脚。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

const chunk = (size: number): Uint8Array => new Uint8Array(size);
const pushes = () => projectsEvents(database.db, PUSHED);

interface Rig {
  api: TestApp;
  root: string;
  token: Token;
  pidFile: string;
  /** 桩把「收到请求体第一块的时刻」写在这里（回显的桩才写）。 */
  seenFile: string;
  /** 等桩把自己的进程号写出来（它起好了才写得出来），回那个号。 */
  started(): Promise<number>;
  /** 带令牌 POST 一份分块的请求体到两个服务地址之一（没有声明长度），缺省是推送的那个。 */
  post(
    body: Uint8Array[],
    more?: Pick<RawOptions, "chunkDelayMs" | "abortAfterChunks" | "waitFor" | "timeoutMs">,
    service?: "upload" | "receive",
  ): Promise<RawReply>;
  /** 收监听之前先等一会儿：推送事件在响应之后才写，别让它落进下一个用例的清表之后。 */
  close(): Promise<void>;
}

/** 装一个起在回环上的服务，http-backend 换成桩；工程直接种进表（桩不碰仓库）。 */
async function rig(
  script: string,
  options: { env?: NodeJS.ProcessEnv; limits?: GitLimits; timers?: Timers } = {},
): Promise<Rig> {
  const root = await roots.fresh();
  const pidFile = join(root, "stub.pids");
  const seenFile = join(root, "stub.seen");
  pidFiles.push(pidFile);
  rigs += 1;
  const api = await boot({
    db: database.db,
    projectsRoot: root,
    projects: {
      gitEndpoint: {
        // 第三个参数：拉起那一刻就替桩记下进程号（它可能来不及自己写，见 nodeBackend）。
        backend: nodeBackend(
          script,
          { STUB_PID_FILE: pidFile, STUB_SEEN_FILE: seenFile, ...options.env },
          pidFile,
        ),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        ...(options.timers === undefined ? {} : { timers: options.timers }),
      },
    },
  });
  const alice = await signIn(database.db, api.app, "alice");
  const token = await createToken(api.app, alice.cookie, "laptop");
  await seedProject(database.db, { slug: SLUG, createdById: alice.user.id }, root);
  const listener = await listenOnLoopback(api.app);
  return {
    api,
    root,
    token,
    pidFile,
    seenFile,
    async started() {
      const deadline = performance.now() + 10_000;
      for (;;) {
        const pid = (await stubPids(pidFile))[0];
        if (pid !== undefined) return pid;
        if (performance.now() > deadline) throw new Error("桩没有把自己的进程号写出来");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    post(body, more = {}, service = "receive") {
      return rawRequest({
        port: listener.port,
        method: "POST",
        path: `${BASE}/git-${service}-pack`,
        headers: {
          ...bearer(token.secret),
          "content-type": `application/x-git-${service}-pack-request`,
        },
        chunks: body,
        ...more,
      });
    },
    async close() {
      await settle();
      await listener.close();
    },
  };
}

describe("流式（规格 GA-15）", () => {
  // 两条都打拉取的地址：桩正常退出，打推送地址的话收场时会去记推送事件（规格 GA-21），和这里验的无关。
  it("桩写一块、等 800 毫秒、再写一块：客户端在桩结束前已收到第一块；不给 Content-Length", async () => {
    const r = await rig(SLOW_REPLY_STUB, { env: { STUB_DELAY_MS: "800" } });
    try {
      const reply = await r.post([chunk(KIB)], {}, "upload");
      expect(reply.error, dumpWarnings(r.api)).toBeUndefined();
      expect(reply.status).toBe(200);
      expect(reply.headers.get("content-type")).toBe("application/x-slow");
      expect(reply.headers.get("content-length")).toBeNull();
      expect(reply.text).toBe("first\nsecond\n");
      expect(span(reply, "firstChunkAt", "endedAt")).toBeGreaterThanOrEqual(500);
      await eventuallyDead(await r.started(), 1_000);
    } finally {
      await r.close();
    }
  });

  it("客户端慢慢发请求体：桩在客户端发完前至少半秒就收到了第一块；收到的字节一块不少，最后等到标准输入结束", async () => {
    const r = await rig(ECHO_STUB);
    try {
      const body = Array.from({ length: 6 }, () => chunk(64 * KIB));
      // 每块之间隔 300 毫秒，发完要一秒半上下
      const reply = await r.post(body, { chunkDelayMs: 300 }, "upload");
      expect(reply.error, dumpWarnings(r.api)).toBeUndefined();
      expect(reply.status).toBe(200);
      expect(reply.headers.get("content-type")).toBe("application/x-stub");
      // 桩记下收到第一块的墙上时刻，和客户端发完的墙上时刻比
      const sentAt = reply.sentAt;
      if (sentAt === undefined) throw new Error("没有记到发完的时刻");
      const firstSeen = Number.parseInt((await readFile(r.seenFile, "utf8")).trim(), 10);
      expect(Number.isInteger(firstSeen)).toBe(true);
      expect(reply.startedAt + sentAt - firstSeen).toBeGreaterThanOrEqual(500);
      const echoed = reply.text ?? "";
      expect(echoed.endsWith("\nEOF")).toBe(true);
      expect(echoed.length).toBe(6 * 64 * KIB + "\nEOF".length);
      await eventuallyDead(await r.started(), 1_000);
    } finally {
      await r.close();
    }
  });
});

describe("请求体上限（规格 GA-16、GA-19、GA-22）", () => {
  it("上限设 1 MiB：没有声明长度的 2 MiB 请求体，数到 1 MiB 就停：客户端收到 413（不是复位），桩进程已结束，不记事件", async () => {
    const r = await rig(ECHO_STUB, { limits: ONE_MIB });
    try {
      const reply = await r.post(Array.from({ length: 32 }, () => chunk(64 * KIB)));
      expect(reply.error, dumpWarnings(r.api)).toBeUndefined();
      expect(reply.status).toBe(413);
      expect(codeOf(reply).code).toBe("projects_git_body_too_large");
      expect(codeOf(reply).message).toBe("单次最多 1 MiB");
      await eventuallyDead(await r.started(), 1_000);
      await settle();
      expect(await pushes()).toEqual([]);
    } finally {
      await r.close();
    }
  });

  it(
    "真的 git 推一个打包数据超过 1 MiB 的提交：推送失败，裸仓库里没有新提交，不记事件",
    async () => {
      const root = await roots.fresh();
      const api = await boot({
        db: database.db,
        projectsRoot: root,
        projects: { gitEndpoint: { limits: ONE_MIB } },
      });
      const alice = await signIn(database.db, api.app, "alice");
      const token = await createToken(api.app, alice.cookie, "laptop");
      const projectId = createdId(await create(api.app, alice.cookie, { slug: SLUG }));
      const listener = await listenOnLoopback(api.app);
      const repo = join(root, "c1");
      const run = (args: string[], cwd: string = repo) =>
        gitHttp(args, cwd, { secret: token.secret, work: root });
      try {
        const cloned = await run(["clone", "-q", listener.gitUrl(SLUG), repo], root);
        expect(cloned.code, cloned.stderr).toBe(0);
        const before = (await run(["rev-parse", "HEAD"])).stdout.trim();
        // 随机字节压不动：打包数据必然超过 1 MiB
        await writeFile(join(repo, "big.bin"), randomBytes(2 * MIB));
        await run(["add", "big.bin"]);
        await run(["commit", "-q", "-m", "too big"]);
        const pushed = await run(["push", "-q", "origin", "main"]);
        expect(pushed.code).not.toBe(0);
        expect(pushed.stderr).toMatch(/413|RPC failed|hung up/u);
        const bare = join(root, `${projectId}.git`);
        const main = await gitHttp(["--git-dir", bare, "rev-parse", "refs/heads/main"], root, {
          work: root,
        });
        expect(main.stdout.trim()).toBe(before);
        await settle();
        expect(await pushes()).toEqual([]);
      } finally {
        await listener.close();
      }
    },
    HEAVY,
  );
});

describe("时长上限（规格 GA-17、GA-19、GA-22）", () => {
  it("上限设 200 毫秒、桩睡 60 秒：请求在 3 秒内结束、回 500，桩进程已结束，不记事件", async () => {
    const r = await rig(SLEEP_STUB, { limits: { maxBodyBytes: MIB, timeoutMs: 200 } });
    try {
      const reply = await r.post([chunk(KIB)]);
      expect(reply.error, dumpWarnings(r.api)).toBeUndefined();
      expect(reply.status).toBe(500);
      expect(reply.text).toContain("时限");
      // 上界 3 秒：收场先等桩进程落定（至多 2 秒），再加到点那 200 毫秒。验的是「到点就收、不陪桩睡满 60 秒」。
      // 2026-12-03 编排者实弹：写成 1 秒时，8 个集成文件并行、机器满载的那一回是 2015 毫秒（单独跑 3 回都过）。
      expect(reply.endedAt).toBeLessThan(3_000);
      await eventuallyDead(await r.started(), 1_000);
      await settle();
      expect(await pushes()).toEqual([]);
    } finally {
      await r.close();
    }
  });

  it("已经在传的到点以断开收场：先到第一块，到点连接被断开，没有第二块", async () => {
    const r = await rig(SLOW_REPLY_STUB, {
      env: { STUB_DELAY_MS: "5000" },
      limits: { maxBodyBytes: MIB, timeoutMs: 1_500 },
    });
    try {
      const reply = await r.post([chunk(KIB)]);
      expect(reply.status, dumpWarnings(r.api)).toBe(200);
      expect(reply.firstChunkAt).toBeLessThan(1_500);
      expect(reply.reset).toBe(true);
      expect(reply.text).toBe("first\n");
      // 上界 5 秒：到点那 1.5 秒加收场等桩进程落地的至多 2 秒，再留余量（同上一条的理由，2026-12-03）。
      expect(reply.endedAt).toBeLessThan(5_000);
      await eventuallyDead(await r.started(), 1_000);
    } finally {
      await r.close();
    }
  });
});

describe("不留永生进程（规格 GA-18）", () => {
  it("客户端发一半请求体就断开：1 秒内桩进程已结束", async () => {
    const r = await rig(ECHO_STUB);
    try {
      const reply = await r.post([chunk(KIB), chunk(KIB), chunk(KIB)], {
        abortAfterChunks: 1,
        waitFor: r.started(),
      });
      expect(reply.error).toBe("客户端主动断开");
      await eventuallyDead(await r.started(), 1_000);
    } finally {
      await r.close();
    }
  });

  it("处理函数中途抛错（定时器起不来）：回 500，桩进程照样收掉", async () => {
    const r = await rig(ECHO_STUB, { timers: throwingTimers });
    try {
      const reply = await r.post([chunk(KIB)]);
      expect(reply.error, dumpWarnings(r.api)).toBeUndefined();
      expect(reply.status).toBe(500);
      expect(reply.text).toContain("internal_error");
      expect(leaksPath(reply.text ?? "", r.root)).toBe(false);
      await eventuallyDead(await r.started(), 1_000);
    } finally {
      await r.close();
    }
  });

  it("上面的失败场景都跑完之后，各个桩进程都已结束", async () => {
    const files = pidFiles.splice(0);
    // 按实际起过的次数对数，不写死（2026-12-03，持续集成第 89 轮：写死 7 时红在「6 不大于等于 7」）。
    expect(files.length, `起了 ${String(rigs)} 次，登记 ${String(files.length)} 个`).toBe(rigs);
    expect(rigs).toBeGreaterThanOrEqual(7);
    let count = 0;
    for (const file of files)
      for (const pid of await stubPids(file)) {
        count += 1;
        expect(alive(pid), `${file} 里的 ${String(pid)}`).toBe(false);
      }
    expect(count).toBeGreaterThanOrEqual(files.length);
  });
});

describe("失败不出服务器路径（规格 GA-20）", () => {
  it("桩往标准错误里写了仓库根目录之后以非零退出：500，正文不含那个值，日志里有同一请求号的报错行；401、404、413、500 都不含", async () => {
    const r = await rig(FAIL_STUB, { limits: ONE_MIB });
    try {
      const reply = await r.post([chunk(KIB)]);
      expect(reply.error, dumpWarnings(r.api)).toBeUndefined();
      expect(reply.status).toBe(500);
      const requestId = reply.headers.get("x-request-id") ?? "";
      expect(requestId).not.toBe("");
      const failed = reply.text ?? "";
      expect(leaksPath(failed, r.root)).toBe(false);
      expect(failed).not.toContain("fatal");
      const errors = r.api.log
        .entries()
        .filter((entry) => entry.requestId === requestId && entry.level === 50);
      expect(errors.length, dumpWarnings(r.api)).toBeGreaterThanOrEqual(1);
      expect(String(errors[0]?.stderr)).toContain(r.root);

      const auth = bearer(r.token.secret);
      const bodies = [
        (await gitCall(r.api.app, `${BASE}/info/refs?service=git-upload-pack`)).text,
        (
          await gitCall(r.api.app, "/git/no-such.git/info/refs?service=git-upload-pack", {
            headers: auth,
          })
        ).text,
        (
          await gitCall(r.api.app, RECEIVE, {
            method: "POST",
            headers: { ...auth, "content-length": String(2 * MIB) },
            body: "0000",
          })
        ).text,
        failed,
      ];
      expect(bodies.length).toBe(4);
      for (const body of bodies) expect(leaksPath(body, r.root)).toBe(false);
      await eventuallyDead(await r.started(), 1_000);
      await settle();
      expect(await pushes()).toEqual([]);
    } finally {
      await r.close();
    }
  });
});
