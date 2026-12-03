import { OutboundError, requestJson } from "@nexus/inspection";
import { createRealTimers } from "@nexus/timers";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  I,
  adminCookie,
  callJson,
  enableModel,
  stageInspection,
  type InspectionStage,
} from "./testing/inspection-stage.ts";
import type { DatabaseHandle } from "@nexus/db";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 出站客户端不读任何代理设置（规格 IN-27；设计 12「验证」的 inspection-proxy）：
 * ① 对着本地起的一个真 HTTP 服务：2xx 带回 JSON、超时落定的种类是 timeout、中止是 aborted、回应超过上限是 too_large；
 * ② 子进程里设了 Node 的环境代理开关（NODE_USE_ENV_PROXY=1，HTTP_PROXY/HTTPS_PROXY 指向不存在的地址），出站客户端照样直连，
 *    http 和 https 各一次——同一个子进程里内置的 fetch 当对照，它走代理、连代理被拒；
 * ③ 进程内：代理环境变量指向不存在的地址，假模型层照样通、探活照样 up；假模型层挂起时 timeoutMs 内落定并记 timeout
 *    （在 inspection-model 里）；关停后定时器队列空（在 inspection-lifecycle 里）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let dir: string;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  dir = await mkdtemp(join(tmpdir(), "nexus-inspection-proxy-"));
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await database.close();
});

describe("出站客户端对着本地起的一个真 HTTP 服务", () => {
  let server: http.Server;
  let base: string;
  const timers = createRealTimers();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"data":[{"id":"m","owned_by":"e"}]}');
      } else if (req.url === "/big") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("x".repeat(70 * 1024));
      } else if (req.url === "/status") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"error":"busy"}');
      } else {
        // /hang：不回
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = (path: string, options: Partial<Parameters<typeof requestJson>[0]> = {}) =>
    requestJson({
      url: `${base}${path}`,
      method: "GET",
      timeoutMs: 5_000,
      timers,
      maxBytes: 65_536,
      headers: { authorization: "Bearer zq-outbound-test" },
      ...options,
    });

  it("2xx 带回 JSON；非 2xx 原样回状态码；请求头照带", async () => {
    await expect(call("/json")).resolves.toEqual({
      status: 200,
      json: { data: [{ id: "m", owned_by: "e" }] },
    });
    await expect(call("/status")).resolves.toMatchObject({ status: 503, json: { error: "busy" } });
  });

  it("超时落定的种类是 timeout（到点的定时器清掉，不留在队列里）", async () => {
    const pending = new Set<number>();
    const counting = {
      set(callback: () => void, ms: number) {
        const handle = timers.set(() => {
          pending.delete(1);
          callback();
        }, ms);
        pending.add(1);
        return handle;
      },
      clear(handle: { id: number }) {
        pending.delete(1);
        timers.clear(handle);
      },
    };
    const failure = await call("/hang", { timeoutMs: 200, timers: counting }).catch(
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(OutboundError);
    expect((failure as OutboundError).kind).toBe("timeout");
    expect(pending.size).toBe(0);
  });

  it("中止是 aborted；调用之前就已经中止的不发", async () => {
    const controller = new AbortController();
    const flight = call("/hang", { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const failure = await flight.catch((err: unknown) => err);
    expect((failure as OutboundError).kind).toBe("aborted");
    const early = new AbortController();
    early.abort();
    const notSent = await call("/json", { signal: early.signal }).catch((err: unknown) => err);
    expect((notSent as OutboundError).kind).toBe("aborted");
  });

  it("回应超过上限是 too_large（带着状态码）", async () => {
    const failure = await call("/big", { maxBytes: 1024 }).catch((err: unknown) => err);
    expect((failure as OutboundError).kind).toBe("too_large");
    expect((failure as OutboundError).status).toBe(200);
  });

  it("连不上（没有人在听）是 refused；报错不带请求头", async () => {
    const failure = await requestJson({
      url: "http://127.0.0.1:9/v1/models",
      method: "GET",
      timeoutMs: 5_000,
      timers,
      maxBytes: 65_536,
      headers: { authorization: "Bearer zq-outbound-test" },
    }).catch((err: unknown) => err);
    expect((failure as OutboundError).kind).toBe("refused");
    expect(String(failure)).not.toContain("zq-outbound-test");
  });
});

describe("子进程里设了 Node 的环境代理开关，出站客户端照样直连（http 和 https 各一次）", () => {
  it("NODE_USE_ENV_PROXY=1 加指向不存在地址的 HTTP_PROXY/HTTPS_PROXY：出站客户端两条都 200，同一进程的 fetch 当对照连代理被拒", async () => {
    // https 那一条要信那张自签证书：证书交给子进程的信任库（NODE_EXTRA_CA_CERTS 在进程启动时读）。
    const caFile = join(dir, "ca.pem");
    const childSource = readFileSync(
      join(import.meta.dirname, "testing", "inspection-proxy-child.ts"),
      "utf8",
    );
    const cert = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(
      childSource,
    )?.[0];
    if (cert === undefined) throw new Error("子进程脚本里没找到测试证书");
    await writeFile(caFile, `${cert}\n`, "utf8");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NODE_EXTRA_CA_CERTS: caFile,
    };
    delete env.NO_PROXY;
    delete env.no_proxy;
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [join(import.meta.dirname, "testing", "inspection-proxy-child.ts")],
        { env, timeout: 30_000, killSignal: "SIGKILL" },
        (err, out) => (err === null ? resolve(out) : reject(new Error(`${err.message}\n${out}`))),
      );
    });
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
      switchOn?: string;
      http: {
        status?: number;
        json?: { data?: Array<{ id: string; owned_by?: string }> };
        error?: string;
      };
      https: {
        status?: number;
        json?: { data?: Array<{ id: string; owned_by?: string }> };
        error?: string;
      };
      control: string;
    };
    expect(result.switchOn).toBe("1");
    expect(result.http, JSON.stringify(result)).toEqual({
      status: 200,
      json: { data: [{ id: "plain-model", owned_by: "plain-engine" }] },
    });
    expect(result.https, JSON.stringify(result)).toEqual({
      status: 200,
      json: { data: [{ id: "tls-model", owned_by: "tls-engine" }] },
    });
    // 对照：开关在这个子进程里真的在起作用——内置的 fetch 把回环地址的请求送去了代理，连代理被拒
    expect(result.control).toMatch(/^fetch ERR/);
  }, 60_000);
});

describe("进程内：代理环境变量指向不存在的地址", () => {
  it("假模型层照样通、探活照样 up；挂起时 timeoutMs 内落定并记 timeout", async () => {
    const saved = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    };
    process.env.HTTP_PROXY = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    process.env.NO_PROXY = "";
    const stage: InspectionStage = await stageInspection(database.db, await roots.fresh(), {
      fake: { behavior: "hang" },
    });
    try {
      expect((await enableModel(stage, { timeoutMs: 300 })).status).toBe(200);
      await stage.app.inspection.service.whenIdle();
      const model = (
        (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
          status: { model: { alive: string } };
        }
      ).status.model;
      expect(model.alive).toBe("up");
      stage.app.inspection.service.review({
        sessionId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        seq: 1,
        text: "密码",
        hits: [],
        traceId: "proxy-review",
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await stage.advance(300);
      const after = (
        (await callJson(stage.app, I.status, await adminCookie(stage))).body as {
          status: { model: { lastUnanswered: { reason: string } } };
        }
      ).status.model;
      expect(after.lastUnanswered.reason).toBe("timeout");
    } finally {
      await stage.stop();
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
