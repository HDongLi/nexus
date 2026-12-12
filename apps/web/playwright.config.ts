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
const modelPort = Number(process.env.E2E_MODEL_PORT ?? apiPort + 2);
const aiUpstreamPort = Number(process.env.E2E_AI_UPSTREAM_PORT ?? apiPort + 4);
const openhandsPort = Number(process.env.E2E_OPENHANDS_PORT ?? apiPort + 5);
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
// 安检的走查用仓里的假模型层（设计 12「端到端」，2026-12-03 T-0096）：第三个服务，探活回在线、问答回 0.9。
const fakeModelLayer = join(
  import.meta.dirname,
  "..",
  "..",
  "modules",
  "inspection",
  "testing",
  "fake-model-layer.ts",
);
// 让平台认为模型层的凭据「配了」（状态里 credentialSet 真，探活和问答才会跑）。一行固定的字，不是凭据：
// 假模型层不核对它，平台只看这个环境变量在不在。走的是和生产一样的配置项，没有为端到端开后门。
const INSPECTION_CREDENTIAL = "nexus-e2e-not-a-credential";
// AI 网关的走查用仓里的假 OpenAI/Ollama 上游（设计 P5「Wave 2 并行任务拆分」，2026-12-07 W2-P5-FE）：
// 第四个服务，核对 AI_GATEWAY_KEY_E2E 占位凭据，支持非流式与带 usage 的 SSE 流式透传。
const fakeAiUpstream = join(
  import.meta.dirname,
  "..",
  "..",
  "modules",
  "ai-gateway",
  "testing",
  "fake-upstream.ts",
);
const AI_GATEWAY_E2E_CREDENTIAL = "nexus-e2e-ai-gateway-key";
// OpenHands 假服务端（2026-12-10 T-0114 设计 1A §6.3 / 1B §6）：第五个服务，承接探活、问答续聊与沙盒步骤流。
const fakeOpenhandsServer = join(
  import.meta.dirname,
  "..",
  "..",
  "modules",
  "sessions",
  "testing",
  "fake-openhands-server.ts",
);

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: { baseURL: `http://127.0.0.1:${webPort}`, trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
      // 安检、AI 网关、备份恢复与切换全平台默认 OpenHands 助手的走查均修改全平台状态，单独排在 chromium-platform 串行项目
      // （设计 12「端到端」2026-12-03 T-0096；设计 P5 2026-12-07 W2-P5-FE；2026-12-10 T-0114；2026-12-12 T-0138）。
      testIgnore:
        /(inspection|ai-gateway|backup|assistants-openhands|dev-dual-channel|wave3-stalker-cybernetics|enterprise-ontology-guardrail)\.spec\.ts$/,
    },
    {
      // dependencies 让它等前一个项目全跑完再跑，不和并行套件抢全平台状态；串行执行避免互相干扰。
      // 依赖项目对命令行的过滤免疫，所以带了参数就要按项目分开跑：e2e/run.ts 替人做这件事（选 --project、带 --no-deps）。
      name: "chromium-platform",
      use: { browserName: "chromium" },
      fullyParallel: false,
      testMatch:
        /(inspection|ai-gateway|backup|assistants-openhands|dev-dual-channel|wave3-stalker-cybernetics|enterprise-ontology-guardrail)\.spec\.ts$/,
      dependencies: ["chromium"],
    },
  ],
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
        // 模型层的凭据「配了」（见上面 INSPECTION_CREDENTIAL 的来由）。凭据本身不进任何接口，页面只显示配没配。
        INSPECTION_MODEL_CREDENTIAL: INSPECTION_CREDENTIAL,
        // AI 网关端到端测试用上游凭据环境变量（设计 P5，2026-12-07 W2-P5-FE）：与假上游 FAKE_UPSTREAM_CREDENTIAL 一致。
        AI_GATEWAY_KEY_E2E: AI_GATEWAY_E2E_CREDENTIAL,
        // 服务器页的走查要仓里的假执行器（设计 06a「端到端」，2026-11-30 T-0050）：走的是和生产一样的配置
        // 路径，没有为端到端开后门。钥匙文件由 e2e/run.ts 在起后端之前写进本轮的数据目录；路径和数据目录一样
        // 在 run.ts 定一次、经环境带进来，这里只从同一个环境变量派生。平台只校验这个文件、不读它的内容。
        SERVERS_EXECUTOR: "fake",
        DEPLOY_KEY_FILE: join(dataDir, "deploy-key"),
        // 发布的走查要用系统的 git 往工程的裸仓推一个带部署声明的提交（设计 06b「端到端」，2026-11-30 T-0053）：
        // 裸仓的根从同一个数据目录派生，和配置的缺省值（<DATA_DIR>/projects）相同——写明是为了 e2e/deploy-kit.ts
        // 推算裸仓位置时有据可依，不靠「缺省恰好是这样」。
        PROJECTS_ROOT: join(dataDir, "projects"),
        // 工程文档的走查（设计 10「端到端」，2026-12-03 T-0092）：文档根也写明在本轮的数据目录下，和 PROJECTS_ROOT 同一个写法——
        // 缺省本来就在数据目录下，写明是为了 project-docs-kit.ts 往里直接放文件时有据可依。
        PROJECT_DOCS_ROOT: join(dataDir, "project-docs"),
        NEXUS_OPENHANDS_SERVER_URL: `http://127.0.0.1:${String(openhandsPort)}`,
        // 能力网关端到端测试显式开启回环（127.0.0.1 / ::1 / localhost）真实测试上游支持，仍永久阻断 169.254.169.254 与私网段（2026-12-11 T-0128）。
        NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK: "1",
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
    {
      // 假模型层：只认回环地址；「列出模型」那个端点回 200 就算它起来了。
      command: `node "${fakeModelLayer}"`,
      url: `http://127.0.0.1:${modelPort}/v1/models`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { ...process.env, FAKE_MODEL_PORT: String(modelPort) },
    },
    {
      // AI 网关假上游：只认回环地址并核对 AI_GATEWAY_KEY_E2E；无头探测 /v1/models 回 401（Playwright 视 < 404 为就绪）。
      command: `node "${fakeAiUpstream}"`,
      url: `http://127.0.0.1:${aiUpstreamPort}/v1/models`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...process.env,
        FAKE_UPSTREAM_PORT: String(aiUpstreamPort),
        FAKE_UPSTREAM_CREDENTIAL: AI_GATEWAY_E2E_CREDENTIAL,
      },
    },
    {
      // OpenHands 假服务端：只认回环地址，/health 回 200 表示就绪（2026-12-10 T-0114）。
      command: `node "${fakeOpenhandsServer}"`,
      url: `http://127.0.0.1:${String(openhandsPort)}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { ...process.env, FAKE_OPENHANDS_PORT: String(openhandsPort) },
    },
  ],
});
