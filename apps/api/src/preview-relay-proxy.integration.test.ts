import type { DatabaseHandle } from "@nexus/db";
import { FAKE_PREVIEW_APP_SCRIPT, type PreviewInstanceView } from "@nexus/preview-relay";
import { projectRepoPath } from "@nexus/projects";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenWithFallback, type Listening } from "./listen.ts";
import { boot, call, createTestDatabase, PAGE_ORIGIN, type TestApp } from "./testing/kit.ts";
import { create as createProject, createdId, git, signIn } from "./testing/projects.ts";

/**
 * `/preview/{slug}/*` 同源 HTTP/SSE 反向代理安全护栏集成测试（PR-12、PR-13、PR-14，2026-12-07）。
 */

const HEAVY = 90_000;
const q = (value: string): string => JSON.stringify(value);
const fakeStartCmd = (): string =>
  `${q(process.execPath)} ${q(FAKE_PREVIEW_APP_SCRIPT)} --version=proxy`;

async function pollUntil(label: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`等不到：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function pushPreviewDecl(repoPath: string): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "nexus-preview-proxy-git-"));
  const gitEnv = {
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.test",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.test",
  };
  try {
    await git(["clone", repoPath, work], undefined, gitEnv);
    await writeFile(
      join(work, "nexus.preview.json"),
      JSON.stringify({ start: fakeStartCmd(), healthPath: "/api/health" }),
      "utf8",
    );
    await git(["add", "-A"], work, gitEnv);
    await git(["commit", "-m", "add preview decl"], work, gitEnv);
    await git(["push", "origin", "HEAD:main"], work, gitEnv);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

function rawHttpGet(
  port: number,
  rawPath: string,
  cookie: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "GET", path: rawPath, headers: { cookie } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.once("error", reject);
    req.end();
  });
}

let database: DatabaseHandle;
let root: string;
let app: TestApp;
let listening: Listening;
let projectId: string;
let aliceCookie: string;

beforeAll(async () => {
  database = await createTestDatabase();
  root = await mkdtemp(join(tmpdir(), "nexus-preview-proxy-"));
  app = await boot({
    db: database.db,
    projectsRoot: join(root, "projects"),
    dataDir: root,
    previewRoot: join(root, "previews"),
    previewRelay: {
      tuning: {
        portMin: 29300,
        portMax: 29310,
        maxBodyBytes: 1024,
        upstreamHeaderTimeoutMs: 400,
        healthPollIntervalMs: 50,
        readyTimeoutMs: 10_000,
      },
    },
  });
  listening = await listenWithFallback(app.app, "127.0.0.1", 29400, 30);
  aliceCookie = (await signIn(database.db, app.app, "alice")).cookie;
  projectId = createdId(await createProject(app.app, aliceCookie, { slug: "demo" }));
  await pushPreviewDecl(projectRepoPath(join(root, "projects"), projectId));
}, HEAVY);

afterAll(async () => {
  await app.previewRelay.service.shutdown();
  listening?.server.closeAllConnections?.();
  await new Promise<void>((resolve) => listening?.server.close(() => resolve()));
  await database.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe("HTTP/SSE 同源反代安全护栏（PR-12、PR-13、PR-14）", () => {
  it(
    "503 未运行、400 路径穿越、302 规范化、Cookie 剥离、身份覆写、重定向改写、SSE、413、504 与异源 POST 403",
    async () => {
      const notRunning = await call(app.app, "/preview/demo/echo", { cookie: aliceCookie });
      expect(notRunning.status).toBe(503);
      expect(notRunning.error?.code).toBe("preview_relay_not_running");

      for (const rawBadPath of [
        "/preview/demo/%2e%2e/secret",
        "/preview/demo/a/../secret",
        "/preview/demo/..",
      ]) {
        const rawRes = await rawHttpGet(listening.port, rawBadPath, aliceCookie);
        expect(rawRes.status, rawBadPath).toBe(400);
        expect((rawRes.body as { error?: { code?: string } }).error?.code).toBe("invalid_request");
      }
      for (const badPath of [
        "/preview/demo/..%2fsecret",
        "/preview/demo//evil.example/x",
        "/preview/demo/foo%00bar",
        "/preview/BAD_SLUG/x",
      ]) {
        const r = await call(app.app, badPath, { cookie: aliceCookie });
        expect(r.status, badPath).toBe(400);
        expect(r.error?.code).toBe("invalid_request");
      }

      expect(
        (
          await call(app.app, `/api/v1/projects/${projectId}/preview/start`, {
            method: "POST",
            cookie: aliceCookie,
            body: {},
          })
        ).status,
      ).toBe(202);
      await pollUntil("demo 就绪", async () => {
        const r = await call(app.app, `/api/v1/projects/${projectId}/preview`, {
          cookie: aliceCookie,
        });
        return (r.body as { preview: PreviewInstanceView }).preview.status === "running";
      });

      const host = new URL(PAGE_ORIGIN).host;
      const slashRes = await app.app.request("/preview/demo?x=1", {
        headers: { host, cookie: aliceCookie },
      });
      expect(slashRes.status).toBe(302);
      expect(slashRes.headers.get("location")).toBe("/preview/demo/?x=1");

      // 剥离 nexus_session、保留 app_cookie、强覆写 X-Nexus-*、附加安全响应头
      const echo = await call(app.app, "/preview/demo/echo?k=1", {
        cookie: `${aliceCookie}; app_cookie=keep-me`,
        headers: {
          "x-nexus-user": "spoofed-user",
          "x-nexus-role": "admin",
          "x-nexus-preview": "0",
          "x-forwarded-prefix": "/evil",
        },
      });
      expect(echo.status).toBe(200);
      expect(echo.headers.get("x-content-type-options")).toBe("nosniff");
      expect(echo.headers.get("referrer-policy")).toBe("no-referrer");
      expect(echo.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      const echoHeaders = (echo.body as { headers: Record<string, string | undefined> }).headers;
      expect(echoHeaders.cookie).toBe("app_cookie=keep-me");
      expect(echoHeaders["x-nexus-user"]).toBe("alice");
      expect(echoHeaders["x-nexus-role"]).toBe("user");
      expect(echoHeaders["x-nexus-preview"]).toBe("1");
      expect(echoHeaders["x-forwarded-prefix"]).toBe("/preview/demo");

      // Set-Cookie 过滤与 Path 改写
      const sc = await call(app.app, "/preview/demo/set-cookie", { cookie: aliceCookie });
      expect(sc.setCookies.some((item) => item.startsWith("nexus_session="))).toBe(false);
      expect(sc.setCookies).toContain("app_pref=dark; Path=/preview/demo/");
      expect(sc.setCookies).toContain("scoped_pref=1; Path=/preview/demo/sub");

      // Location 重定向改写且不泄露回环端口
      const rel = await app.app.request("/preview/demo/redirect-rel", {
        headers: { host, cookie: aliceCookie },
      });
      expect(rel.headers.get("location")).toBe("/preview/demo/next?from=rel");
      const abs = await app.app.request("/preview/demo/redirect-abs", {
        headers: { host, cookie: aliceCookie },
      });
      expect(abs.headers.get("location")).toBe("/preview/demo/dashboard?x=1");

      // SSE 不缓冲透传
      const sse = await app.app.request("/preview/demo/sse", {
        headers: { host, cookie: aliceCookie },
      });
      expect(sse.headers.get("content-type")).toContain("text/event-stream");
      const sseBody = await sse.text();
      expect(sseBody).toContain("data: event-1");
      expect(sseBody).toContain("data: event-2");

      // 异源 POST 403、同源 POST 200
      const crossPost = await call(app.app, "/preview/demo/echo", {
        method: "POST",
        cookie: aliceCookie,
        origin: "https://evil.example",
        body: { ok: 1 },
      });
      expect(crossPost.status).toBe(403);
      expect(crossPost.error?.code).toBe("csrf_origin_mismatch");
      expect(
        (
          await call(app.app, "/preview/demo/echo", {
            method: "POST",
            cookie: aliceCookie,
            origin: PAGE_ORIGIN,
            body: { ok: 1 },
          })
        ).status,
      ).toBe(200);

      // 超限请求体（Content-Length + 无 Content-Length 流式）均回 413
      const overCl = await app.app.request("/preview/demo/echo", {
        method: "POST",
        headers: { host, cookie: aliceCookie, "content-length": "2048" },
        body: "a".repeat(2048),
      });
      expect(overCl.status).toBe(413);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(600));
          c.enqueue(new Uint8Array(600));
          c.close();
        },
      });
      const overStream = await app.app.request(
        new Request(`${PAGE_ORIGIN}/preview/demo/echo`, {
          method: "POST",
          headers: { host, cookie: aliceCookie },
          body: stream,
          duplex: "half",
        } as RequestInit),
      );
      expect(overStream.status).toBe(413);

      // 上游响应头超时 504
      const timeoutRes = await call(app.app, "/preview/demo/hang-header", { cookie: aliceCookie });
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.error?.code).toBe("preview_relay_upstream_timeout");

      // 流式请求体停滞时：上游超时 504、上游早断 502、上游早回 400 均必须即时返回且不死锁。
      const stalledRequest = (path: string) =>
        new Request(`${PAGE_ORIGIN}${path}`, {
          method: "POST",
          headers: { host, origin: PAGE_ORIGIN, cookie: aliceCookie },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([123]));
              // 故意不关闭，模拟停滞的 chunked 上传流。
            },
          }),
          duplex: "half",
        } as RequestInit);

      const stalledTimeout = await app.app.request(stalledRequest("/preview/demo/hang-header"));
      expect(stalledTimeout.status).toBe(504);

      const stalledDrop = await app.app.request(stalledRequest("/preview/demo/drop-early"));
      expect(stalledDrop.status).toBe(502);

      const stalledEarly = await app.app.request(stalledRequest("/preview/demo/early-reply"));
      expect(stalledEarly.status).toBe(400);
      expect(await stalledEarly.json()).toEqual({ early: true });
    },
    HEAVY,
  );
});
