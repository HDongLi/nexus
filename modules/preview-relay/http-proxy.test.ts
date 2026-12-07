import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * 审查修复回归单测（2026-12-07）：
 * 验证在子进程开启 NODE_USE_ENV_PROXY=1 且 HTTP_PROXY/HTTPS_PROXY 指向不可达死端口、清空 NO_PROXY 时，
 * 内置 fetch 对照被代理拦下，而健康探活 createDefaultHealthProbe 与 HTTP 反向代理 createPreviewHttpProxy
 * 均通过独立直连 Agent 100% 绕过环境代理直连 127.0.0.1 成功。
 */

const execFileAsync = promisify(execFile);

describe("回环探活与 HTTP 反代绕过 NODE_USE_ENV_PROXY=1 环境代理", () => {
  it("设死 HTTP_PROXY + NODE_USE_ENV_PROXY=1 时 fetch 失败对照，探活与反代均直连 200", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: req.url, user: req.headers["x-nexus-user"] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const pipelineUrl = pathToFileURL(
      fileURLToPath(new URL("./pipeline.ts", import.meta.url)),
    ).href;
    const proxyUrl = pathToFileURL(fileURLToPath(new URL("./http-proxy.ts", import.meta.url))).href;
    const sharedUrl = pathToFileURL(fileURLToPath(new URL("./shared.ts", import.meta.url))).href;

    const script = `
      import { Hono } from "hono";
      import { createDefaultHealthProbe } from ${JSON.stringify(pipelineUrl)};
      import { createPreviewHttpProxy } from ${JSON.stringify(proxyUrl)};
      import { DEFAULT_TUNING } from ${JSON.stringify(sharedUrl)};

      const port = Number(process.env.TEST_TARGET_PORT);
      const control = await fetch("http://127.0.0.1:" + port + "/api/health")
        .then((r) => "fetch:" + r.status)
        .catch(() => "fetch:blocked");

      const probeOk = await createDefaultHealthProbe()({
        port,
        healthPath: "/api/health",
        signal: new AbortController().signal,
      });

      const proxy = createPreviewHttpProxy(
        {
          deps: {
            sessionCookieName: "nexus_session",
            originAllowed: () => true,
            publicOrigin: undefined,
            authenticateSession: async () => ({
              user: { id: "u1", username: "alice", isAdmin: false },
              groupIds: [],
            }),
            projects: {
              list: async () => [],
              canSee: async () => true,
              slugOf: async () => "demo",
              bySlug: async () => ({ id: "p1" }),
            },
            portPool: { isInRange: (p) => p === port },
            tuning: DEFAULT_TUNING,
            log: { warn: () => {}, error: () => {} },
          },
        },
        {
          getActiveTarget: () => ({ port }),
          touchActivity: () => {},
        },
      );

      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("requestId", "req-proxy-bypass");
        await next();
      });
      app.all("/preview/*", (c) => proxy.handle(c));

      const res = await app.request("http://127.0.0.1/preview/demo/hello", {
        headers: { cookie: "nexus_session=tok" },
      });
      const body = await res.json();
      process.stdout.write(JSON.stringify({ control, probeOk, status: res.status, body }));
    `;

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          cwd: fileURLToPath(new URL(".", import.meta.url)),
          env: {
            ...process.env,
            TEST_TARGET_PORT: String(port),
            NODE_USE_ENV_PROXY: "1",
            HTTP_PROXY: "http://127.0.0.1:1",
            HTTPS_PROXY: "http://127.0.0.1:1",
            NO_PROXY: "",
          },
          timeout: 15_000,
        },
      );
      const parsed = JSON.parse(stdout) as {
        control: string;
        probeOk: boolean;
        status: number;
        body: { proxied: string; user: string };
      };
      expect(parsed.control).toBe("fetch:blocked");
      expect(parsed.probeOk).toBe(true);
      expect(parsed.status).toBe(200);
      expect(parsed.body).toEqual({ proxied: "/hello", user: "alice" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
