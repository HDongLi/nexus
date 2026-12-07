// Isolated E2E stage for Track P6 (spec DR-19; design P6 §5.1, 2026-12-07 W5-P6-FE).
// Uses ONLY Node built-ins (never imports modules/* or apps/api/* to respect web-only-via-contract).
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ACCOUNTS, type Account } from "./accounts.ts";
import { freePort } from "./ports.ts";

export const E2E_DR_CONFIG = {
  secretId: "e2e-cos-secret-id",
  secretKey: "e2e-cos-secret-key",
  bucket: "dr-e2e-bucket",
  region: "ap-e2e",
  prefix: "nexus-e2e-dr",
  kumaSlug: "prod",
} as const;

export interface FakeCosHandle {
  url: string;
  objects: Map<string, { body: Buffer; sha256: string; etag: string }>;
  holdArtifactPut(target: number): { reached: Promise<void>; release(): void };
  close(): Promise<void>;
}

export interface IsolatedDrStage {
  projectsRoot: string;
  webUrl: string;
  cos: FakeCosHandle;
  kuma: { url: string; close(): Promise<void> };
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const digest = (alg: "md5" | "sha1" | "sha256", data: string | Buffer) =>
  createHash(alg).update(data).digest("hex");
const hmac = (key: string, data: string) => createHmac("sha1", key).update(data).digest("hex");
const enc3986 = (v: string) =>
  encodeURIComponent(v).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const canon = (rec: Record<string, string>, trim: boolean) =>
  Object.entries(rec)
    .map(([k, v]): [string, string] => [enc3986(k.toLowerCase()), enc3986(trim ? v.trim() : v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

function verifyCosAuth(
  req: http.IncomingMessage,
  method: string,
  path: string,
  query: Record<string, string>,
): boolean {
  const auth = req.headers.authorization;
  if (!auth) return false;
  const kv = new Map(
    auth.split("&").map((p): [string, string] => {
      const i = p.indexOf("=");
      return [p.slice(0, i), p.slice(i + 1)];
    }),
  );
  const kt = kv.get("q-key-time");
  const sig = kv.get("q-signature");
  if (
    kv.get("q-sign-algorithm") !== "sha1" ||
    kv.get("q-ak") !== E2E_DR_CONFIG.secretId ||
    !kt ||
    !sig
  ) {
    return false;
  }
  const hdrs: Record<string, string> = {};
  for (const k of (kv.get("q-header-list") ?? "").split(";").filter(Boolean)) {
    const rawKey = decodeURIComponent(k);
    const v = req.headers[rawKey];
    if (v === undefined) return false;
    hdrs[rawKey] = Array.isArray(v) ? v.join(",") : v;
  }
  const qMap: Record<string, string> = {};
  const lower = new Map(Object.entries(query).map(([k, v]) => [enc3986(k.toLowerCase()), v]));
  for (const k of (kv.get("q-url-param-list") ?? "").split(";").filter(Boolean)) {
    const v = lower.get(k);
    if (v === undefined) return false;
    qMap[decodeURIComponent(k)] = v;
  }
  const httpStr = `${method.toLowerCase()}\n${path}\n${canon(qMap, false)}\n${canon(hdrs, true)}\n`;
  const exp = hmac(hmac(E2E_DR_CONFIG.secretKey, kt), `sha1\n${kt}\n${digest("sha1", httpStr)}\n`);
  const a = Buffer.from(sig);
  const b = Buffer.from(exp);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks);
}

const listenLocal = async (srv: http.Server): Promise<string> => {
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${String((srv.address() as { port: number }).port)}`;
};

const closeSrv = (srv: http.Server) =>
  new Promise<void>((r) => {
    srv.closeAllConnections?.();
    srv.close(() => r());
  });

async function startFakeCos(): Promise<FakeCosHandle> {
  const objects = new Map<string, { body: Buffer; sha256: string; etag: string }>();
  let putCount = 0;
  let hold: { target: number; hit: () => void; wait: Promise<void>; release: () => void } | null =
    null;

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const key = u.pathname.replace(/^\/+/, "");
      const query = Object.fromEntries(u.searchParams.entries());
      const method = (req.method ?? "GET").toUpperCase();
      if (!verifyCosAuth(req, method, u.pathname, query)) {
        res.writeHead(403, { "content-type": "application/xml" });
        return void res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
      }
      if (method === "HEAD") {
        const hit = objects.get(key);
        if (!hit) return void res.writeHead(404).end();
        const h = {
          "content-length": String(hit.body.length),
          etag: hit.etag,
          "x-cos-meta-sha256": hit.sha256,
        };
        return void res.writeHead(200, h).end();
      }
      if (method === "DELETE") {
        objects.delete(key);
        return void res.writeHead(204).end();
      }
      if (method === "PUT") {
        const body = await readBody(req);
        if (key.includes("/artifacts/") && hold !== null && ++putCount === hold.target) {
          hold.hit();
          await hold.wait;
        }
        const etag = `"${digest("md5", body)}"`;
        const sha256 = String(req.headers["x-cos-meta-sha256"] ?? "") || digest("sha256", body);
        objects.set(key, { body, sha256, etag });
        return void res.writeHead(200, { etag }).end();
      }
      res.writeHead(405).end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  const url = await listenLocal(server);
  return {
    url,
    objects,
    holdArtifactPut(target) {
      let hit!: () => void;
      let done!: () => void;
      const reached = new Promise<void>((r) => (hit = r));
      const wait = new Promise<void>((r) => (done = r));
      const timer = setTimeout(done, 25_000);
      const release = () => {
        clearTimeout(timer);
        hold = null;
        done();
      };
      putCount = 0;
      hold = { target, hit, wait, release };
      return { reached, release };
    },
    close: () => {
      hold?.release();
      return closeSrv(server);
    },
  };
}

async function startFakeKuma(): Promise<{ url: string; close(): Promise<void> }> {
  const m = (id: number, name: string) => ({ id, name });
  const pageJson = JSON.stringify({
    publicGroupList: [
      { name: "核心服务", monitorList: [m(1, "生产门户"), m(2, "认证网关")] },
      { name: "后台任务", monitorList: [m(3, "数据同步")] },
    ],
  });
  const beatJson = JSON.stringify({
    heartbeatList: {
      "1": [{ status: 1, ping: 14.2, time: "2026-12-07 10:00:00.000" }],
      "2": [{ status: 0, ping: null, time: "2026-12-07 10:00:05.000" }],
      "3": [{ status: 2, ping: 32, time: "2026-12-07 10:00:10.000" }],
    },
    uptimeList: { "1_24": 0.9998, "2_24": 0.875, "3_24": 0.995 },
  });
  let closed = false;
  const slug = E2E_DR_CONFIG.kumaSlug;
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const hdr = { "content-type": "application/json" };
    if (p === `/api/status-page/${slug}`) res.writeHead(200, hdr).end(pageJson);
    else if (p === `/api/status-page/heartbeat/${slug}`) res.writeHead(200, hdr).end(beatJson);
    else res.writeHead(404).end();
  });
  return {
    url: await listenLocal(server),
    close: () => (closed ? Promise.resolve() : ((closed = true), closeSrv(server))),
  };
}

function runCmd(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdinText?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let [out, err] = ["", ""];
    c.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    c.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    c.once("error", reject).once("exit", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd}（${String(code)}）：${err || out}`)),
    );
    c.stdin.end(opts.stdinText ?? "");
  });
}

function spawnSvc(cmd: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const push = (chunk: string) => {
    lines.push(...chunk.split(/\r?\n/).filter((l) => l.trim() !== ""));
    if (lines.length > 40) lines.splice(0, lines.length - 40);
  };
  const detached = process.platform !== "win32";
  const stdio: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
  const child = spawn(cmd, args, { cwd, env, detached, stdio, windowsHide: true });
  child.stdout?.setEncoding("utf8").on("data", push);
  child.stderr?.setEncoding("utf8").on("data", push);
  return { child, tail: () => lines.join("\n") };
}

function tryKillGroup(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

async function killTree(child: ChildProcess | undefined): Promise<void> {
  if (!child?.pid || child.exitCode !== null) return;
  const exited = new Promise<void>((r) =>
    child.exitCode !== null ? r() : child.once("exit", () => r()),
  );
  if (process.platform === "win32") {
    const tk = ["/PID", String(child.pid), "/T", "/F"];
    await new Promise<void>((r) => execFile("taskkill", tk, { windowsHide: true }, () => r()));
    return void (await Promise.race([exited, sleep(3_000)]));
  }
  if (!tryKillGroup(child.pid, "SIGTERM")) return;
  if (!(await Promise.race([exited.then(() => true), sleep(4_000).then(() => false)]))) {
    tryKillGroup(child.pid, "SIGKILL");
    await Promise.race([exited, sleep(2_000)]);
  }
}

async function waitHttp(url: string, child: ChildProcess, tail: () => string, label: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${label} 启动退出（${String(child.exitCode)}）：\n${tail()}`);
    }
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2_000) })).status < 500) return;
    } catch {
      // retry until ready
    }
    await sleep(250);
  }
  throw new Error(`等待 ${label} 就绪超时（${url}）：\n${tail()}`);
}

export async function pushFilesToIsolatedRepo(
  projectsRoot: string,
  projectId: string,
  files: Record<string, string>,
): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "nexus-e2e-dr-git-"));
  const git = (args: readonly string[]) =>
    runCmd("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", ...args], {
      cwd: work,
    });
  try {
    await git(["clone", "-q", pathToFileURL(join(projectsRoot, `${projectId}.git`)).href, "."]);
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(work, name)), { recursive: true });
      await writeFile(join(work, name), content, "utf8");
    }
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", "异地容灾端到端部署与数据声明"]).catch((e: unknown) => {
      if (!/nothing to commit|nothing added to commit/.test(String(e))) throw e;
    });
    await git(["push", "-q", "origin", "HEAD:main"]);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function startIsolatedDrStage(): Promise<IsolatedDrStage> {
  const webRoot = join(import.meta.dirname, "..");
  const apiRoot = join(webRoot, "..", "api");
  const root = await mkdtemp(join(tmpdir(), "nexus-e2e-dr-"));
  const dataDir = join(root, "data");
  const projectsRoot = join(dataDir, "projects");
  const deployKeyFile = join(dataDir, "deploy-key");
  let cos: FakeCosHandle | undefined;
  let kuma: { url: string; close(): Promise<void> } | undefined;
  let apiProc: ChildProcess | undefined;
  let viteProc: ChildProcess | undefined;
  const close = async (): Promise<void> => {
    await Promise.all([killTree(viteProc), killTree(apiProc)]);
    await Promise.all([cos?.close(), kuma?.close()]);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(deployKeyFile, "nexus-e2e-not-a-key\n", { encoding: "utf8", mode: 0o600 });
    for (const a of [ACCOUNTS.main, ACCOUNTS.other] as readonly Account[]) {
      const flags = ["--username", a.username, ...(a.admin ? ["--admin"] : []), "--password-stdin"];
      await runCmd(process.execPath, ["src/scripts/create-user.ts", ...flags], {
        cwd: apiRoot,
        env: { ...process.env, DATA_DIR: dataDir },
        stdinText: `${a.password}\n`,
      });
    }
    [cos, kuma] = await Promise.all([startFakeCos(), startFakeKuma()]);
    const apiPort = await freePort(4620);
    const webPort = await freePort(apiPort + 1);
    const apiUrl = `http://127.0.0.1:${String(apiPort)}`;
    const webUrl = `http://127.0.0.1:${String(webPort)}`;
    const apiSvc = spawnSvc(process.execPath, ["src/main.ts"], apiRoot, {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(apiPort),
      PORT_ATTEMPTS: "1",
      LOG_LEVEL: "warn",
      DATA_DIR: dataDir,
      PROJECTS_ROOT: projectsRoot,
      SERVERS_EXECUTOR: "fake",
      DEPLOY_KEY_FILE: deployKeyFile,
      DR_COS_SECRET_ID: E2E_DR_CONFIG.secretId,
      DR_COS_SECRET_KEY: E2E_DR_CONFIG.secretKey,
      DR_COS_BUCKET: E2E_DR_CONFIG.bucket,
      DR_COS_REGION: E2E_DR_CONFIG.region,
      DR_COS_PREFIX: E2E_DR_CONFIG.prefix,
      DR_COS_ENDPOINT: cos.url,
      DR_STAGING_ROOT: join(root, "dr-staging"),
      UPTIME_KUMA_BASE_URL: kuma.url,
      UPTIME_KUMA_SLUG: E2E_DR_CONFIG.kumaSlug,
      UPTIME_KUMA_TIMEOUT_MS: "1500",
    });
    apiProc = apiSvc.child;
    await waitHttp(`${apiUrl}/api/v1/system/health`, apiProc, apiSvc.tail, "独立 API");

    const vitePkgPath = createRequire(import.meta.url).resolve("vite/package.json");
    const viteBin = join(
      dirname(vitePkgPath),
      (JSON.parse(await readFile(vitePkgPath, "utf8")) as { bin: { vite: string } }).bin.vite,
    );
    const viteSvc = spawnSvc(
      process.execPath,
      [viteBin, "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"],
      webRoot,
      { ...process.env, API_PROXY: apiUrl },
    );
    viteProc = viteSvc.child;
    await waitHttp(`${webUrl}/`, viteProc, viteSvc.tail, "独立 Vite");
    return { projectsRoot, webUrl, cos, kuma, close };
  } catch (err) {
    await close();
    throw err;
  }
}
