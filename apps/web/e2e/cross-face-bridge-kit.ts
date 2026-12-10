// Dual-instance (isolated Prod + isolated Dev) harness for cross-face bridge E2E (2026-12-10 T-0118).
// Zero imports from apps/api or modules/* (web-only-via-contract): spawns real Prod & Dev API processes.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { nextLoopbackPort, startEdgeProxy } from "./cross-face-bridge-proxy.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";

const execFileAsync = promisify(execFile);

export const BRIDGE_NODE_ID = "prod-alpha";
export const BRIDGE_SHARED_SECRET = "e2e-prod-alpha-shared-hmac-secret-32chars!!";
export const BRIDGE_PASS = "bridge-e2e-pass-1";
export const PROD_PROJECT_SLUG = "billing-portal";
export const PROD_PROJECT_TITLE = "账单门户生产端";
export const DEV_PROJECT_TITLE = "账单门户研发仓";

const API_DIR = join(import.meta.dirname, "..", "..", "api");
const FAKE_ASSISTANT = join(
  import.meta.dirname,
  "../../..",
  "modules/sessions/testing/fake-assistant.ts",
);

async function seedCliUser(dataDir: string, username: string, isAdmin: boolean): Promise<void> {
  const flags = [
    "src/scripts/create-user.ts",
    "--username",
    username,
    ...(isAdmin ? ["--admin"] : []),
    "--password-stdin",
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, flags, {
      cwd: API_DIR,
      env: { ...process.env, DATA_DIR: dataDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`建账号 ${username} 失败 (${String(code)}): ${stderr.trim()}`)),
    );
    child.stdin.end(`${BRIDGE_PASS}\n`);
  });
}

function spawnApi(
  label: string,
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; logs: () => string } {
  const chunks: string[] = [];
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: API_DIR,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const push = (buf: Buffer) => {
    chunks.push(buf.toString("utf8"));
    if (chunks.length > 80) chunks.shift();
  };
  child.stdout?.on("data", push);
  child.stderr?.on("data", push);
  child.on("error", (err) => chunks.push(`[${label} error] ${err.message}\n`));
  return { child, logs: () => chunks.join("") };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(resolve, 8_000).unref();
  });
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(child.pid), "/T", "/F"]).catch(() => undefined);
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
  await exited;
}

async function waitHttpOk(url: string, getLogs: () => string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status >= 200 && res.status < 400) return;
    } catch {
      // 启动中
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`等待服务就绪超时 (${url})：\n${getLogs()}`);
}

async function seedProdProjectBeforeLockdown(prodDataDir: string, port: number): Promise<string> {
  const origin = `http://127.0.0.1:${String(port)}`;
  const boot = spawnApi("prod-seed", {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    PORT_ATTEMPTS: "1",
    LOG_LEVEL: "warn",
    DATA_DIR: prodDataDir,
    NEXUS_FACE_MODE: "all",
  });
  try {
    await waitHttpOk(`${origin}/api/v1/system/health`, boot.logs);
    const login = await fetch(`${origin}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "prodadmin", password: BRIDGE_PASS }),
    });
    const cookie = (login.headers.getSetCookie()[0] ?? "").split(";", 1)[0] ?? "";
    const created = await fetch(`${origin}/api/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ slug: PROD_PROJECT_SLUG, displayName: PROD_PROJECT_TITLE }),
    });
    if (created.status !== 201) throw new Error(`预建生产工程失败: ${String(created.status)}`);
    return ((await created.json()) as { project: { id: string } }).project.id;
  } finally {
    await stopChild(boot.child);
  }
}

export interface DualBridgeCluster {
  prodWebOrigin: string;
  devWebOrigin: string;
  prodProjectId: string;
  stop: () => Promise<void>;
}

export async function startDualBridgeCluster(sharedViteOrigin: string): Promise<DualBridgeCluster> {
  const rootDir = await mkdtemp(join(tmpdir(), "nexus-e2e-bridge-"));
  const prodDataDir = join(rootDir, "prod-data");
  const devDataDir = join(rootDir, "dev-data");
  await Promise.all([
    mkdir(prodDataDir, { recursive: true }),
    mkdir(devDataDir, { recursive: true }),
  ]);

  await Promise.all([
    (async () => {
      await seedCliUser(prodDataDir, "prodadmin", true);
      await seedCliUser(prodDataDir, "conflict_local", false);
    })(),
    (async () => {
      await seedCliUser(devDataDir, "devchief", true);
      await seedCliUser(devDataDir, "conflict_local", false);
    })(),
  ]);

  const seedPort = await nextLoopbackPort(18320);
  const prodProjectId = await seedProdProjectBeforeLockdown(prodDataDir, seedPort);
  const prodApiPort = await nextLoopbackPort(seedPort + 1);
  const prodWebPort = await nextLoopbackPort(prodApiPort + 1);
  const devApiPort = await nextLoopbackPort(prodWebPort + 1);
  const devWebPort = await nextLoopbackPort(devApiPort + 1);

  const prodApiOrigin = `http://127.0.0.1:${String(prodApiPort)}`;
  const devApiOrigin = `http://127.0.0.1:${String(devApiPort)}`;
  const prodWebOrigin = `http://localhost:${String(prodWebPort)}`;
  const devWebOrigin = `http://127.0.0.1:${String(devWebPort)}`;

  const [closeProdEdge, closeDevEdge] = await Promise.all([
    startEdgeProxy(prodWebPort, prodApiOrigin, sharedViteOrigin, true),
    startEdgeProxy(devWebPort, devApiOrigin, sharedViteOrigin, false),
  ]);

  const devApi = spawnApi("dev-api", {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(devApiPort),
    PORT_ATTEMPTS: "1",
    LOG_LEVEL: "warn",
    DATA_DIR: devDataDir,
    NEXUS_FACE_MODE: "dev",
    ASSISTANTS: JSON.stringify([
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_TASK_MODE: "1" },
      },
    ]),
    BRIDGE_PEERS_JSON: JSON.stringify([
      { nodeId: BRIDGE_NODE_ID, secretEnvName: "BRIDGE_SECRET_PROD_ALPHA", baseUrl: prodApiOrigin },
    ]),
    BRIDGE_SECRET_PROD_ALPHA: BRIDGE_SHARED_SECRET,
  });
  const prodApi = spawnApi("prod-api", {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(prodApiPort),
    PORT_ATTEMPTS: "1",
    LOG_LEVEL: "warn",
    DATA_DIR: prodDataDir,
    NEXUS_FACE_MODE: "prod",
    BRIDGE_NODE_ID,
    BRIDGE_DEV_BASE_URL: devApiOrigin,
    BRIDGE_DEV_PUBLIC_ORIGIN: devWebOrigin,
    BRIDGE_SHARED_SECRET,
  });

  const stop = async () => {
    await Promise.all([
      closeProdEdge(),
      closeDevEdge(),
      stopChild(prodApi.child),
      stopChild(devApi.child),
    ]);
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    await Promise.all([
      waitHttpOk(`${devApiOrigin}/api/v1/system/health`, devApi.logs),
      waitHttpOk(`${prodApiOrigin}/api/v1/system/health`, prodApi.logs),
    ]);
  } catch (err) {
    await stop();
    throw err;
  }

  return { prodWebOrigin, devWebOrigin, prodProjectId, stop };
}

export async function assertNarrow430x932(page: Page, hasSidebar = true): Promise<void> {
  await page.setViewportSize({ width: 430, height: 932 });
  if (hasSidebar) {
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
  }
  await expectFitsHorizontally(page);
  await page.setViewportSize({ width: 1280, height: 800 });
}
