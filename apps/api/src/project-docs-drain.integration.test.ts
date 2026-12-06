import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { Agent, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keepAliveCall, makeChunks, startStreamingProxy } from "./testing/drain-http.ts";
import { listenOnLoopback, type Listener } from "./testing/git-stage.ts";
import { createTestDatabase, PAGE_ORIGIN } from "./testing/kit.ts";
import { uploadIdOf } from "./testing/project-docs-routes.ts";
import {
  DOCS,
  KIB,
  MIB,
  stageProjectDocs,
  uploadPath,
  type ProjectDocsStage,
} from "./testing/project-docs-stage.ts";
import { codeOf, rawRequest } from "./testing/raw-http.ts";

/**
 * 工程文档分片上传早拒排空（2026-12-06，design-10-project-docs.md 遗留 a）：
 *
 * 起两层真 HTTP：后端真听回环端口 + 一层不缓冲请求体的流式反代（对标开发代理与边缘 nginx 的
 * proxy_request_buffering off），覆盖 8 MiB 分片错偏移（409）、坏查询串（400）、未知上传（404）、
 * 慢发跨过 @hono/node-server 500ms 排空窗、超 9 MiB 排空上限不白排、未登录 401 与跨来源 403 不排空（I-35），
 * 以及同一条 keep-alive 连接 409 后紧跟探测 GET。
 */

const HOST = new URL(PAGE_ORIGIN).host;
const ORIGIN = PAGE_ORIGIN;
const DOC_CHUNK = 8 * MIB;

let database: DatabaseHandle;
let stage: ProjectDocsStage;
let listener: Listener;
let proxy: { server: Server; port: number };
let projectId: string;

async function openUpload(path: string, size = 16 * MIB): Promise<string> {
  const begun = await stage.alice.begin(projectId, path, size);
  expect(begun.status, JSON.stringify(begun.body)).toBe(201);
  return uploadIdOf(begun);
}

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageProjectDocs(database.db);
  projectId = await stage.alice.newProject("docs-drain");
  listener = await listenOnLoopback(stage.app.app);
  proxy = await startStreamingProxy(listener.port);
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
  await listener.close();
  await stage.close();
  await database.close();
});

describe("工程文档分片上传早拒排空（design-10 遗留 a）", () => {
  it("经流式反代：8 MiB 错偏移（409）、错查询串（400）、未知上传（404）都稳定拿到 JSON 失败体，零 502/断连", async () => {
    const uploadId = await openUpload("drain-8m.bin");
    try {
      for (let round = 0; round < 2; round++) {
        const mismatch = await rawRequest({
          port: proxy.port,
          method: "POST",
          path: `${uploadPath(projectId, uploadId)}/chunks?offset=7`,
          headers: {
            host: HOST,
            origin: ORIGIN,
            cookie: stage.alice.cookie,
            "content-type": "application/octet-stream",
            "content-length": String(DOC_CHUNK),
          },
          chunks: makeChunks(DOC_CHUNK, 256 * KIB),
        });
        expect(mismatch.reset, `409 round=${round}`).toBe(false);
        expect(mismatch.status, mismatch.text).toBe(409);
        expect(codeOf(mismatch).code).toBe("project_docs_offset_mismatch");
        expect(codeOf(mismatch).message).toContain("0");
      }

      const badQuery = await rawRequest({
        port: proxy.port,
        method: "POST",
        path: `${uploadPath(projectId, uploadId)}/chunks?offset=bad`,
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(DOC_CHUNK),
        },
        chunks: makeChunks(DOC_CHUNK, 256 * KIB),
      });
      expect(badQuery.reset).toBe(false);
      expect(badQuery.status, badQuery.text).toBe(400);
      expect(codeOf(badQuery).code).toBe("invalid_request");

      const ghost = await rawRequest({
        port: proxy.port,
        method: "POST",
        path: `${uploadPath(projectId, randomUUID())}/chunks?offset=0`,
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(DOC_CHUNK),
        },
        chunks: makeChunks(DOC_CHUNK, 256 * KIB),
      });
      expect(ghost.reset).toBe(false);
      expect(ghost.status, ghost.text).toBe(404);
      expect(codeOf(ghost).code).toBe("project_docs_not_found");

      expect((await stage.alice.probe(projectId, "drain-8m.bin")).body).toEqual({ size: 0 });
    } finally {
      await stage.alice.fail(projectId, uploadId);
    }
  }, 30_000);

  it("跨过 @hono/node-server 500ms 排空窗的慢发 8 MiB 错偏移分片，经反代仍稳拿 409 与 JSON 失败体", async () => {
    const uploadId = await openUpload("drain-slow-8m.bin");
    try {
      // 16 块 × 512 KiB = 8 MiB，块间 45ms ≈ 720ms > 500ms（@hono/node-server DRAIN_TIMEOUT_MS）：
      // 没有排空时底层 500ms 即复位连接、反代回 502；排空后等 8 MiB 收齐才回 409。
      const reply = await rawRequest({
        port: proxy.port,
        method: "POST",
        path: `${uploadPath(projectId, uploadId)}/chunks?offset=99`,
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(DOC_CHUNK),
        },
        chunks: makeChunks(DOC_CHUNK, 512 * KIB),
        chunkDelayMs: 45,
      });
      expect(reply.reset).toBe(false);
      expect(reply.status, reply.text).toBe(409);
      expect(codeOf(reply).code).toBe("project_docs_offset_mismatch");
      expect(reply.firstChunkAt).toBeGreaterThanOrEqual(550);
      expect(reply.endedAt).toBeDefined();
    } finally {
      await stage.alice.fail(projectId, uploadId);
    }
  }, 20_000);

  it("申报 Content-Length 超过 9 MiB 排空上限的慢发错偏移分片：不白排，立即回 409", async () => {
    const uploadId = await openUpload("drain-over-cap.bin");
    try {
      const size = 10 * MIB;
      const started = performance.now();
      const reply = await rawRequest({
        port: listener.port,
        method: "POST",
        path: `${uploadPath(projectId, uploadId)}/chunks?offset=99`,
        headers: {
          host: HOST,
          origin: ORIGIN,
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(size),
        },
        // 20 块 × 512 KiB，块间 100ms ≈ 2 秒；超过 9 MiB 上限应跳过排空、几十毫秒即回 409。
        chunks: makeChunks(size, 512 * KIB),
        chunkDelayMs: 100,
      });
      expect(reply.status, reply.text).toBe(409);
      expect(codeOf(reply).code).toBe("project_docs_offset_mismatch");
      expect(reply.sentAt).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(800);
    } finally {
      await stage.alice.fail(projectId, uploadId);
    }
  }, 15_000);

  it("未登录（401）与跨来源（403）不排空正文（守住 I-35）：慢发立即回 401 / 403", async () => {
    const uploadId = await openUpload("drain-guards.bin");
    try {
      const path = `${uploadPath(projectId, uploadId)}/chunks?offset=7`;
      const t401 = performance.now();
      const unauth = await rawRequest({
        port: listener.port,
        method: "POST",
        path,
        headers: {
          host: HOST,
          origin: ORIGIN,
          "content-type": "application/octet-stream",
          "content-length": String(MIB),
        },
        chunks: makeChunks(MIB, 64 * KIB),
        chunkDelayMs: 100,
      });
      expect(unauth.status).toBe(401);
      expect(codeOf(unauth).code).toBe("auth_required");
      expect(unauth.sentAt).toBeUndefined();
      expect(performance.now() - t401).toBeLessThan(800);

      const t403 = performance.now();
      const crossOrigin = await rawRequest({
        port: listener.port,
        method: "POST",
        path,
        headers: {
          host: HOST,
          origin: "https://evil.example",
          cookie: stage.alice.cookie,
          "content-type": "application/octet-stream",
          "content-length": String(MIB),
        },
        chunks: makeChunks(MIB, 64 * KIB),
        chunkDelayMs: 100,
      });
      expect(crossOrigin.status).toBe(403);
      expect(codeOf(crossOrigin).code).toBe("csrf_origin_mismatch");
      expect(crossOrigin.sentAt).toBeUndefined();
      expect(performance.now() - t403).toBeLessThan(800);
    } finally {
      await stage.alice.fail(projectId, uploadId);
    }
  }, 15_000);
});

describe("同一条 keep-alive 连接：8 MiB 409 紧跟探测 GET 复用套接字回 200", () => {
  it("直连与经反代：8 MiB 错偏移 409 之后在同一连接上立刻探测，全部毫秒级回 200 且复用套接字", async () => {
    const file = "drain-keepalive.bin";
    const uploadId = await openUpload(file);
    const directAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    const proxyAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    const payload = new Uint8Array(DOC_CHUNK).fill(0x64);
    try {
      for (const [label, port, agent] of [
        ["direct", listener.port, directAgent],
        ["proxy", proxy.port, proxyAgent],
      ] as const) {
        let reusedCount = 0;
        for (let round = 0; round < 3; round++) {
          const bg = Promise.all([
            stage.alice.probe(projectId, file),
            stage.alice.probe(projectId, file),
          ]);
          const rejected = await keepAliveCall({
            agent,
            port,
            host: HOST,
            origin: ORIGIN,
            method: "POST",
            path: `${uploadPath(projectId, uploadId)}/chunks?offset=5`,
            cookie: stage.alice.cookie,
            body: payload,
          });
          expect(rejected.status, `${label}#${round} post`).toBe(409);
          expect((JSON.parse(rejected.text) as { error: { code: string } }).error.code).toBe(
            "project_docs_offset_mismatch",
          );

          const probed = await keepAliveCall({
            agent,
            port,
            host: HOST,
            origin: ORIGIN,
            method: "GET",
            path: `${DOCS(projectId).uploads}?path=${encodeURIComponent(file)}`,
            cookie: stage.alice.cookie,
          });
          await bg;
          expect(probed.status, `${label}#${round} probe`).toBe(200);
          expect(JSON.parse(probed.text)).toEqual({ size: 0 });
          expect(probed.elapsedMs).toBeLessThan(2_000);
          if (probed.socket === rejected.socket) reusedCount += 1;
        }
        expect(reusedCount, `${label} 至少应复用同一条 keep-alive 套接字`).toBeGreaterThan(0);
      }
    } finally {
      directAgent.destroy();
      proxyAgent.destroy();
      await stage.alice.fail(projectId, uploadId);
    }
  }, 30_000);
});
