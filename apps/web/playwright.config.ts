// End-to-end: start the real API and the real page server, then drive the page in a browser.
// 2026-11-26. Both servers belong to this run, so Playwright starts them and stops them.
//
// Keep this file free of decisions. Playwright loads it again in every worker process, so a
// port probed or a directory cleared here happens several times, with different results. The
// ports and the data directory are decided once in e2e/run.ts and arrive here by environment;
// the defaults below only apply when Playwright is started by hand.
//
// The page only ever talks to its own origin. /api reaches the backend through the dev server's
// proxy, which is the same shape as a reverse proxy standing in front of the app in production.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defineConfig } from "@playwright/test";

const apiPort = Number(process.env.E2E_API_PORT ?? 4260);
const webPort = Number(process.env.E2E_WEB_PORT ?? apiPort + 1);
const dataDir = process.env.E2E_DATA_DIR ?? join(tmpdir(), "nexus-e2e");
const api = `http://127.0.0.1:${apiPort}`;
// Read from Vite's own manifest: its `exports` does not expose bin/, so resolving that path
// by name is refused.
const viteManifest = createRequire(import.meta.url).resolve("vite/package.json");
const vite = join(
  dirname(viteManifest),
  (JSON.parse(readFileSync(viteManifest, "utf8")) as { bin: { vite: string } }).bin.vite,
);
// The sessions spec needs an assistant it can actually launch: the in-repo fake assistant
// (spec A-27), wired through the same ASSISTANTS configuration the deployment uses. The path
// is decided here once; every worker reads it from this environment (see the note below on
// why decisions do not live in this file's siblings).
const fakeAssistant = join(
  import.meta.dirname,
  "..",
  "..",
  "modules",
  "sessions",
  "testing",
  "fake-assistant.ts",
);
const ASSISTANTS = JSON.stringify([
  {
    id: "fake",
    name: "假助手",
    command: [process.execPath, fakeAssistant],
    // Task mode (2026-11-29, fifth slice): with it on, a message carrying one of the fake
    // assistant's signals is acted on (commit, blocked + ask, failed, done); a message without
    // one is echoed exactly as before. No existing spec sends a signal, so they are unaffected.
    env: { FAKE_TASK_MODE: "1" },
  },
]);

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: { baseURL: `http://127.0.0.1:${webPort}`, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  // `env` replaces the environment rather than adding to it, so PATH has to come along.
  webServer: [
    {
      command: "node src/main.ts",
      cwd: join(import.meta.dirname, "..", "api"),
      url: `${api}/api/v1/system/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(apiPort),
        // The port was probed a moment ago. If it is taken anyway, fail at startup instead of
        // moving: the page's proxy would keep pointing at the port that was agreed on.
        PORT_ATTEMPTS: "1",
        LOG_LEVEL: "warn",
        DATA_DIR: dataDir,
        ASSISTANTS,
        // 服务器页的走查要仓里的假执行器（设计 06a「端到端」，2026-11-30 T-0050）：走的是和生产一样的配置
        // 路径，没有为端到端开后门。钥匙文件由 e2e/run.ts 在起后端之前写进本轮的数据目录；路径和数据目录一样
        // 在 run.ts 定一次、经环境带进来，这里只从同一个环境变量派生。平台只校验这个文件、不读它的内容。
        SERVERS_EXECUTOR: "fake",
        DEPLOY_KEY_FILE: join(dataDir, "deploy-key"),
        // 发布的走查要用系统的 git 往工程的裸仓推一个带部署声明的提交（设计 06b「端到端」，2026-11-30 T-0053）：
        // 裸仓的根从同一个数据目录派生，和配置的缺省值（<DATA_DIR>/projects）相同——写明是为了 e2e/deploy-kit.ts
        // 推算裸仓位置时有据可依，不靠「缺省恰好是这样」。
        PROJECTS_ROOT: join(dataDir, "projects"),
      },
    },
    {
      command: `node "${vite}" --host 127.0.0.1 --port ${webPort} --strictPort`,
      cwd: import.meta.dirname,
      url: `http://127.0.0.1:${webPort}`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { ...process.env, API_PROXY: api },
    },
  ],
});
