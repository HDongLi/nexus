import type { DatabaseHandle } from "@nexus/db";
import { startFakeKumaServer, type UptimeStatusShape } from "@nexus/dr-extension";
import { createFakeClockTimers } from "@nexus/timers";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { shutdownApp } from "./shutdown.ts";
import { boot, call, createTestDatabase, memoryLog } from "./testing/kit.ts";
import { cannedGit, signIn } from "./testing/projects.ts";

/**
 * 外部存活状态卡（Uptime-Kuma）协议级集成测试（规格 DR-15、DR-16）：
 * 验证正常解析、NODE_USE_ENV_PROXY=1 + HTTP_PROXY 死端口绕代理直连、超时截断、超 1 MiB 与 3xx 拦截、
 * 30s 新鲜缓存与 5 并发单飞、300s 降级窗缓存与过期不可用、3s 强制刷新冷却及零后台定时器。
 */

const execFileAsync = promisify(execFile);
const UPTIME_PATH = "/api/v1/extensions/uptime/status";

let database: DatabaseHandle;
let rootDir = "";

beforeAll(async () => {
  database = await createTestDatabase();
  rootDir = await mkdtemp(join(tmpdir(), "nexus-dr-uptime-"));
}, 60_000);

afterAll(async () => {
  await database.close();
  if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("Uptime-Kuma 只读服务端拉取、缓存降级与零后台定时器（规格 DR-15、DR-16）", () => {
  it("本地真实 HTTP 假 Kuma：30s 缓存、5 并发单飞、断连后 300s 内 degraded、过期 unavailable、3s 刷新冷却与零后台定时器", async () => {
    const kuma = await startFakeKumaServer({ slug: "prod" });
    const { clock, timers } = createFakeClockTimers(new Date("2026-12-07T08:00:00.000Z"));
    const cfg = loadConfig({
      UPTIME_KUMA_BASE_URL: kuma.url,
      UPTIME_KUMA_SLUG: "prod",
      UPTIME_KUMA_TIMEOUT_MS: "1500",
      UPTIME_KUMA_CACHE_TTL_SECONDS: "30",
      UPTIME_KUMA_STALE_TTL_SECONDS: "300",
    });
    const app = await boot({
      db: database.db,
      clock,
      dataDir: join(rootDir, "cache-data"),
      projects: { git: cannedGit() },
      drExtensionConfig: cfg.drExtension,
      drExtension: { timers },
    });

    try {
      // 启动零后台定时器（DR-16）
      expect(timers.pendingCount()).toBe(0);
      const admin = await signIn(database.db, app.app, "uptime-admin-1", true);

      // 1. 并发 5 个请求单飞合并：仅发出 1 轮（2 条路径：status-page + heartbeat）
      const replies = await Promise.all(
        Array.from({ length: 5 }, () => call(app.app, UPTIME_PATH, { cookie: admin.cookie })),
      );
      expect(kuma.requests).toHaveLength(2);
      for (const reply of replies) {
        expect(reply.status).toBe(200);
        const body = reply.body as UptimeStatusShape;
        expect(body.provider).toBe("uptime-kuma");
        expect(body.state).toBe("ok");
        expect(body.cached).toBe(false);
        expect(body.summary).toEqual({ total: 2, up: 1, down: 1, degraded: 0 });
        expect(body.monitors[0]).toMatchObject({
          id: "1",
          name: "生产门户",
          group: "核心服务",
          status: "up",
          uptime24h: 99.98,
          pingMs: 14,
        });
      }

      // 2. 25 秒内命中新鲜缓存，上游不再收到请求
      clock.tick(25_000);
      const cached = (await call(app.app, UPTIME_PATH, { cookie: admin.cookie }))
        .body as UptimeStatusShape;
      expect(kuma.requests).toHaveLength(2);
      expect(cached.state).toBe("ok");
      expect(cached.cached).toBe(true);

      // 3. ?refresh=true 强制拉取一次，紧接着 2 秒内再次 refresh 被 3 秒冷却挡住
      const forced = (await call(app.app, `${UPTIME_PATH}?refresh=true`, { cookie: admin.cookie }))
        .body as UptimeStatusShape;
      expect(kuma.requests).toHaveLength(4);
      expect(forced.cached).toBe(false);

      clock.tick(2_000);
      const cooled = (await call(app.app, `${UPTIME_PATH}?refresh=true`, { cookie: admin.cookie }))
        .body as UptimeStatusShape;
      expect(kuma.requests).toHaveLength(4);
      expect(cooled.cached).toBe(true);

      // 4. 关闭上游服务：在 300 秒降级窗内仍 200 返回 degraded 与历史监控项（零地址外泄）
      await kuma.close();
      clock.tick(35_000);
      const degraded = (await call(app.app, UPTIME_PATH, { cookie: admin.cookie }))
        .body as UptimeStatusShape;
      expect(degraded.state).toBe("degraded");
      expect(degraded.cached).toBe(true);
      expect(degraded.monitors).toHaveLength(2);
      expect(degraded.reason).not.toContain("127.0.0.1");

      // 5. 拨表超过 300 秒降级窗：200 返回 unavailable 且 monitors 为空
      clock.tick(301_000);
      const unavailable = (await call(app.app, UPTIME_PATH, { cookie: admin.cookie }))
        .body as UptimeStatusShape;
      expect(unavailable.state).toBe("unavailable");
      expect(unavailable.cached).toBe(false);
      expect(unavailable.monitors).toEqual([]);
      expect(unavailable.summary).toEqual({ total: 0, up: 0, down: 0, degraded: 0 });
      expect(timers.pendingCount()).toBe(0);
    } finally {
      await shutdownApp(app, { close: async () => undefined });
      await kuma.close().catch(() => undefined);
    }
  });

  it("硬超时截断、超 1 MiB 限体拒绝、3xx 重定向拦截且无地址/正文外泄（规格 DR-15）", async () => {
    const kuma = await startFakeKumaServer({ slug: "prod" });
    const memLog = memoryLog();
    const cfg = loadConfig({
      UPTIME_KUMA_BASE_URL: kuma.url,
      UPTIME_KUMA_SLUG: "prod",
      UPTIME_KUMA_TIMEOUT_MS: "500",
    });
    const app = await boot({
      db: database.db,
      log: memLog,
      dataDir: join(rootDir, "fault-data"),
      projects: { git: cannedGit() },
      drExtensionConfig: cfg.drExtension,
    });
    try {
      const admin = await signIn(database.db, app.app, "uptime-admin-2", true);

      for (const mode of ["oversized", "redirect", "malformed", "hang"] as const) {
        kuma.mode = mode;
        const start = performance.now();
        const res = await call(app.app, `${UPTIME_PATH}?refresh=true`, { cookie: admin.cookie });
        const elapsed = performance.now() - start;
        expect(res.status, mode).toBe(200);
        const body = res.body as UptimeStatusShape;
        expect(body.state, mode).toBe("unavailable");
        expect(JSON.stringify(body), mode).not.toContain(kuma.url);
        expect(JSON.stringify(body), mode).not.toContain("169.254.169.254");
        if (mode === "hang") {
          expect(elapsed).toBeLessThan(2_500);
        }
      }
    } finally {
      await shutdownApp(app, { close: async () => undefined });
      await kuma.close();
    }
  });

  it("独立子进程设 HTTP_PROXY 死端口 + NODE_USE_ENV_PROXY=1：fetch 走代理失败对照，kumaClient 绕代理直连成功（规格 DR-15）", async () => {
    const kuma = await startFakeKumaServer({ slug: "prod" });
    const script = `
      import { createKumaClient } from "@nexus/dr-extension";
      const baseUrl = process.env.TEST_KUMA_URL;
      const client = createKumaClient({ baseUrl, slug: "prod", timeoutMs: 3000, bypassProxy: true });
      const snapshot = await client.fetch();
      const control = await fetch(baseUrl + "/api/status-page/prod")
        .then((r) => "fetch:" + r.status)
        .catch(() => "fetch:blocked");
      process.stdout.write(JSON.stringify({ total: snapshot.summary.total, control }));
    `;
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            TEST_KUMA_URL: kuma.url,
            NODE_USE_ENV_PROXY: "1",
            HTTP_PROXY: "http://127.0.0.1:1",
            HTTPS_PROXY: "http://127.0.0.1:1",
            NO_PROXY: "",
          },
          timeout: 15_000,
        },
      );
      const parsed = JSON.parse(stdout) as { total: number; control: string };
      expect(parsed.total).toBe(2);
      expect(parsed.control).toBe("fetch:blocked");
    } finally {
      await kuma.close();
    }
  });
});
