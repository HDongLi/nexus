import type { DatabaseHandle } from "@nexus/db";
import { Agent, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keepAliveCall, makeChunks, startStreamingProxy } from "./testing/drain-http.ts";
import { codeOf, rawRequest } from "./testing/raw-http.ts";
import { HOST, stageDataJobs, type DataJobsStage } from "./testing/data-jobs-stage.ts";
import { listenOnLoopback, type Listener } from "./testing/git-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 兼容面写路由早拒排空（2026-12-06 T-0112，review-09b 观察 (一)/(二)）。
 *
 * 起两层真 HTTP：后端真听回环端口 + 一层不缓冲请求体的流式反代（对标开发代理与边缘 nginx 的
 * proxy_request_buffering off），覆盖 768 KiB / 1 MiB 错偏移（409）、多键（400）、整包早拒（400/404）、
 * 略超单片上限（413）、远超排尾余量（413 及时截断）、慢速跨过 @hono/node-server 500ms 排空窗、
 * 未登录 401 与跨来源 403 不排空（I-35），以及同一条 keep-alive 连接紧跟回探 GET。
 */

const KIB = 1024;
const MIB = 1024 * KIB;
const ORIGIN = `http://${HOST.host}`;

let database: DatabaseHandle;
let stage: DataJobsStage;
let listener: Listener;
let proxy: { server: Server; port: number };

async function openSession(): Promise<string> {
  const reply = await stage.alice.begin({ app: "demo-app", filename: "drain.bin" });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body as { sid: string }).sid;
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDataJobs(database.db);
  listener = await listenOnLoopback(stage.app.app);
  proxy = await startStreamingProxy(listener.port);
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
  await listener.close();
  await stage.close();
  await database.close();
});

describe("兼容面写路由早拒排空（T-0112，review-09b 观察 (一)）", () => {
  it("经流式反代：768 KiB 与 1 MiB 错偏移（409）和多键（400）各三轮全部拿到状态码和人话，零 502/断连", async () => {
    const sid = await openSession();
    try {
      for (const size of [768 * KIB, MIB]) {
        for (let round = 0; round < 3; round++) {
          const mismatch = await rawRequest({
            port: proxy.port,
            method: "POST",
            path: `/api/datajobs/chunk?sid=${sid}&offset=7`,
            headers: {
              host: HOST.host,
              origin: ORIGIN,
              cookie: stage.alice.cookie,
              "content-type": "application/octet-stream",
              "content-length": String(size),
            },
            chunks: makeChunks(size),
          });
          expect(mismatch.reset, `409 size=${size} round=${round}`).toBe(false);
          expect(mismatch.status, mismatch.text).toBe(409);
          expect(codeOf(mismatch).code).toBe("data_jobs_chunk_offset_mismatch");
          expect(codeOf(mismatch).message).toContain("盘上已经有 0 字节");

          const badQuery = await rawRequest({
            port: proxy.port,
            method: "POST",
            path: `/api/datajobs/chunk?sid=${sid}&offset=0&app=demo-app`,
            headers: {
              host: HOST.host,
              origin: ORIGIN,
              cookie: stage.alice.cookie,
              "content-type": "application/octet-stream",
              "content-length": String(size),
            },
            chunks: makeChunks(size),
          });
          expect(badQuery.reset, `400 size=${size} round=${round}`).toBe(false);
          expect(badQuery.status, badQuery.text).toBe(400);
          expect(codeOf(badQuery).code).toBe("invalid_request");
        }
      }
    } finally {
      await stage.alice.abortSession(sid);
    }
  }, 30_000);

  it("跨过 @hono/node-server 500ms 排空上限的慢发 1 MiB 错偏移分片，经反代仍稳拿 409 与 JSON 失败体", async () => {
    const sid = await openSession();
    try {
      // 16 块 × 64 KiB = 1 MiB，块间 45ms ≈ 720ms > 500ms（@hono/node-server 常量 DRAIN_TIMEOUT_MS）：
      // 没有排空时底层 500ms 就 destroySoon，反代回 502 / 连接重置；排空后等收齐再回 409。
      const reply = await rawRequest({
        port: proxy.port,
        method: "POST",
        path: `/api/datajobs/chunk?sid=${sid}&offset=99`,
        headers: {
          host: HOST.host,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(MIB),
        },
        chunks: makeChunks(MIB, 64 * KIB),
        chunkDelayMs: 45,
      });
      expect(reply.reset).toBe(false);
      expect(reply.status, reply.text).toBe(409);
      expect(codeOf(reply).code).toBe("data_jobs_chunk_offset_mismatch");
      // 必须等到 1 MiB 正文全部到达（约 700ms）后才回 409，而不是 10ms 早拒把连接复位。
      expect(reply.firstChunkAt).toBeGreaterThanOrEqual(550);
      expect(reply.endedAt).toBeDefined();
    } finally {
      await stage.alice.abortSession(sid);
    }
  }, 15_000);

  it("整包 POST /api/datajobs（768 KiB）多键（400）和未知工程（404）经反代都能拿到人话", async () => {
    const badQuery = await rawRequest({
      port: proxy.port,
      method: "POST",
      path: "/api/datajobs?app=demo-app&extra=1",
      headers: {
        host: HOST.host,
        origin: ORIGIN,
        cookie: stage.alice.cookie,
        "content-type": "application/octet-stream",
        "content-length": String(768 * KIB),
      },
      chunks: makeChunks(768 * KIB),
    });
    expect(badQuery.reset).toBe(false);
    expect(badQuery.status, badQuery.text).toBe(400);
    expect(codeOf(badQuery).code).toBe("invalid_request");

    const unknownApp = await rawRequest({
      port: proxy.port,
      method: "POST",
      path: "/api/datajobs?app=no-such-app",
      headers: {
        host: HOST.host,
        origin: ORIGIN,
        cookie: stage.alice.cookie,
        "content-type": "application/octet-stream",
        "content-length": String(768 * KIB),
      },
      chunks: makeChunks(768 * KIB),
    });
    expect(unknownApp.reset).toBe(false);
    expect(unknownApp.status, unknownApp.text).toBe(404);
    expect(codeOf(unknownApp).code).toBe("not_found");
  }, 15_000);

  it("略超单片 1 MiB 上限（1 MiB + 64 KiB）经反代稳拿 413 且盘上 0 字节", async () => {
    const sid = await openSession();
    try {
      const size = MIB + 64 * KIB;
      const reply = await rawRequest({
        port: proxy.port,
        method: "POST",
        path: `/api/datajobs/chunk?sid=${sid}&offset=0`,
        headers: {
          host: HOST.host,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(size),
        },
        chunks: makeChunks(size),
      });
      expect(reply.reset).toBe(false);
      expect(reply.status, reply.text).toBe(413);
      expect(codeOf(reply).code).toBe("data_jobs_chunk_too_large");
      expect(await stage.alice.probe(sid)).toMatchObject({
        status: 200,
        body: { ok: true, size: 0 },
      });
    } finally {
      await stage.alice.abortSession(sid);
    }
  }, 15_000);

  it("远超单片与排尾余量（> drainCap = 2 MiB）：及时停止排空并回 413，盘上 0 字节（2026-12-06 T-0112 审查）", async () => {
    const sid = await openSession();
    try {
      // 前 5 块共 2 MiB + 64 KiB（约 480ms 即越过 drainCap），后面再挂 20 块慢尾（全发完要 ~2.9 秒）：
      // 服务端在越过 drainCap 后立刻取消流并回 413，不会白等后面 2.4 秒的慢尾。
      const chunks = [
        ...makeChunks(2 * MIB, 512 * KIB),
        new Uint8Array(64 * KIB).fill(0x5a),
        ...makeChunks(20 * 64 * KIB, 64 * KIB),
      ];
      const totalSize = chunks.reduce((sum, part) => sum + part.byteLength, 0);
      const started = performance.now();
      const reply = await rawRequest({
        port: listener.port,
        method: "POST",
        path: `/api/datajobs/chunk?sid=${sid}&offset=0`,
        headers: {
          host: HOST.host,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(totalSize),
        },
        chunks,
        chunkDelayMs: 120,
      });
      expect(reply.status, reply.text).toBe(413);
      expect(codeOf(reply).code).toBe("data_jobs_chunk_too_large");
      expect(reply.sentAt).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(await stage.alice.probe(sid)).toMatchObject({
        status: 200,
        body: { ok: true, size: 0 },
      });
    } finally {
      await stage.alice.abortSession(sid);
    }
  }, 15_000);

  it("未登录（401）不排空正文（守住 I-35）：慢发 1 MiB 立即回 401，不等正文发完", async () => {
    const started = performance.now();
    const reply = await rawRequest({
      port: listener.port,
      method: "POST",
      path: "/api/datajobs?app=demo-app",
      headers: {
        host: HOST.host,
        origin: ORIGIN,
        "content-type": "application/octet-stream",
        "content-length": String(MIB),
      },
      // 慢发要 ~1.6 秒；未登录闸在排空之前，应该几十毫秒就回 401。
      chunks: makeChunks(MIB, 64 * KIB),
      chunkDelayMs: 100,
    });
    expect(reply.status).toBe(401);
    expect(codeOf(reply).code).toBe("auth_required");
    expect(performance.now() - started).toBeLessThan(800);
  }, 10_000);

  it("跨来源（403 csrf_origin_mismatch）不排空正文（守住 I-35）：慢发 1 MiB 立即回 403，不等正文发完", async () => {
    const started = performance.now();
    const reply = await rawRequest({
      port: listener.port,
      method: "POST",
      path: "/api/datajobs?app=demo-app",
      headers: {
        host: HOST.host,
        origin: "https://evil.example",
        cookie: stage.alice.cookie,
        "content-type": "application/octet-stream",
        "content-length": String(MIB),
      },
      // 慢发要 ~1.6 秒；来源校验在排空之前，带有效登录态也应几十毫秒即回 403。
      chunks: makeChunks(MIB, 64 * KIB),
      chunkDelayMs: 100,
    });
    expect(reply.status).toBe(403);
    expect(codeOf(reply).code).toBe("csrf_origin_mismatch");
    expect(reply.sentAt).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(800);
  }, 10_000);
});

describe("同一条 keep-alive 连接：409 紧跟回探 GET 不挂起（review-09b 观察 (二)）", () => {
  it("直连与经反代：1 MiB 错偏移 409 之后在同一套接字上立刻回探 GET（带并发负载），8 轮全在毫秒级回 200", async () => {
    const sid = await openSession();
    const directAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    const proxyAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    const payload = new Uint8Array(MIB).fill(0x63);
    try {
      for (const [label, port, agent] of [
        ["direct", listener.port, directAgent],
        ["proxy", proxy.port, proxyAgent],
      ] as const) {
        let reusedCount = 0;
        for (let round = 0; round < 4; round++) {
          // 同步施一点并发查询负载，贴近 review-09b「带负载」再查条件。
          const bg = Promise.all([stage.alice.probe(sid), stage.alice.probe(sid)]);
          const rejected = await keepAliveCall({
            agent,
            port,
            host: HOST.host,
            origin: ORIGIN,
            method: "POST",
            path: `/api/datajobs/chunk?sid=${sid}&offset=5`,
            cookie: stage.alice.cookie,
            body: payload,
          });
          expect(rejected.status, `${label}#${round} post`).toBe(409);
          expect((JSON.parse(rejected.text) as { error: { code: string } }).error.code).toBe(
            "data_jobs_chunk_offset_mismatch",
          );

          const probed = await keepAliveCall({
            agent,
            port,
            host: HOST.host,
            origin: ORIGIN,
            method: "GET",
            path: `/api/datajobs/chunk?sid=${sid}`,
            cookie: stage.alice.cookie,
          });
          await bg;
          expect(probed.status, `${label}#${round} probe`).toBe(200);
          expect(JSON.parse(probed.text)).toEqual({ ok: true, size: 0 });
          expect(probed.elapsedMs).toBeLessThan(2_000);
          if (probed.socket === rejected.socket) reusedCount += 1;
        }
        expect(reusedCount, `${label} 至少应复用同一条 keep-alive 套接字`).toBeGreaterThan(0);
      }
    } finally {
      directAgent.destroy();
      proxyAgent.destroy();
      await stage.alice.abortSession(sid);
    }
  }, 30_000);
});
