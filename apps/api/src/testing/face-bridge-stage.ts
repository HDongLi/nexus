import { serve } from "@hono/node-server";
import type { DatabaseHandle, Db } from "@nexus/db";
import { BRIDGE_HEADERS, generateBridgeNonce, signBridgeRequest } from "@nexus/face-bridge";
import { createFakeOidcClient, type OidcRuntimeConfig } from "@nexus/identity";
import { sql } from "drizzle-orm";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeApp, type Composed } from "../compose.ts";
import { shutdownApp } from "../shutdown.ts";
import {
  clock,
  cookieHeader,
  createTestDatabase,
  memoryLog,
  seedUser,
  type Clock,
  type FailureBody,
} from "./kit.ts";
import { queueTimers } from "./queue-stage.ts";

/**
 * 双独立 PGlite 实例 + 双真实 127.0.0.1 HTTP 服务跨面桥接集成测试夹具（2026-12-10 T-0117，设计 2B §6）。
 * Prod 与 Dev 拥有完全隔离的数据库与内存实例，所有跨面同步、换票与意见回写均走真实回环 TCP HTTP + HMAC-SHA256。
 */

export const ALPHA_NODE = "prod-alpha";
export const BETA_NODE = "prod-beta";
export const ALPHA_SECRET = "alpha-shared-hmac-secret-32-chars-minimum-ok!";
export const BETA_SECRET = "beta-shared-hmac-secret-32-chars-minimum-ok!!";
export const USER_PASS = "bridge-pass-1234";

export interface SwitchableLoopbackServer {
  readonly port: number;
  readonly origin: string;
  bindApp(app: Composed["app"]): void;
  setOffline(offline: boolean): void;
  close(): Promise<void>;
}

async function startSwitchableLoopback(): Promise<SwitchableLoopbackServer> {
  let boundApp: Composed["app"] | undefined;
  let offline = false;
  const activeSockets = new Set<Socket>();

  const server = serve({
    fetch: (request) => {
      if (boundApp === undefined) {
        return new Response("server booting", { status: 503 });
      }
      return boundApp.fetch(request);
    },
    hostname: "127.0.0.1",
    port: 0,
    overrideGlobalObjects: false,
  }) as Server;

  server.on("connection", (socket: Socket) => {
    if (offline) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${String(port)}`;

  return {
    port,
    origin,
    bindApp(app) {
      boundApp = app;
    },
    setOffline(next) {
      offline = next;
      if (next) {
        for (const s of activeSockets) s.destroy();
        activeSockets.clear();
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export interface HttpJsonReply {
  status: number;
  headers: Headers;
  body: unknown;
  error: FailureBody | undefined;
  setCookies: string[];
  cookie: string;
}

export async function httpJson(
  origin: string,
  path: string,
  options: {
    method?: string | undefined;
    cookie?: string | undefined;
    headers?: Record<string, string> | undefined;
    body?: unknown;
    redirect?: "follow" | "error" | "manual" | undefined;
  } = {},
): Promise<HttpJsonReply> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie !== undefined && options.cookie !== "") {
    headers.cookie = options.cookie;
  }
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    redirect: options.redirect ?? "manual",
  };
  if (options.body !== undefined) {
    headers["content-type"] ??= "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(`${origin}${path}`, init);
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text !== "") {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = text;
    }
  }
  const setCookies = res.headers.getSetCookie();
  const firstCookie = setCookies[0];
  return {
    status: res.status,
    headers: res.headers,
    body: parsed,
    error: (parsed as { error?: FailureBody } | undefined)?.error,
    setCookies,
    cookie: firstCookie === undefined ? "" : cookieHeader(firstCookie),
  };
}

export async function signedM2mCall(
  origin: string,
  path: string,
  input: {
    nodeId: string;
    secret: string;
    body: unknown;
    timestampSeconds: number;
    nonce?: string;
    overrideSignature?: string;
  },
): Promise<HttpJsonReply> {
  const rawJson = JSON.stringify(input.body);
  const rawBytes = Buffer.from(rawJson, "utf8");
  const nonce = input.nonce ?? generateBridgeNonce();
  const signedHeaders = signBridgeRequest({
    nodeId: input.nodeId,
    secret: input.secret,
    method: "POST",
    path,
    body: rawBytes,
    timestampSeconds: input.timestampSeconds,
    nonce,
  });
  if (input.overrideSignature !== undefined) {
    signedHeaders[BRIDGE_HEADERS.signature] = input.overrideSignature;
  }
  const res = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...signedHeaders,
    },
    body: rawBytes,
  });
  const text = await res.text();
  const parsed = text === "" ? undefined : (JSON.parse(text) as unknown);
  return {
    status: res.status,
    headers: res.headers,
    body: parsed,
    error: (parsed as { error?: FailureBody } | undefined)?.error,
    setCookies: res.headers.getSetCookie(),
    cookie: "",
  };
}

export interface DualBridgeWorld {
  time: Clock;
  prodDb: DatabaseHandle;
  devDb: DatabaseHandle;
  prodServer: SwitchableLoopbackServer;
  devServer: SwitchableLoopbackServer;
  prodApi: Composed;
  devApi: Composed;
  prodOidc: ReturnType<typeof createFakeOidcClient>;
  prodAdmin: { id: string; cookie: string };
  devAdmin: { id: string; cookie: string };
  devLead: { id: string; cookie: string };
  flushProdToDev(): Promise<void>;
  flushDevToProd(): Promise<void>;
  oidcLoginOnProd(claims: {
    sub: string;
    preferredUsername: string;
    name: string;
  }): Promise<{ cookie: string; userId: string }>;
  cleanup(): Promise<void>;
}

export async function createDualBridgeWorld(): Promise<DualBridgeWorld> {
  const rootDir = await mkdtemp(join(tmpdir(), "nexus-face-bridge-dual-"));
  for (const sub of [
    "prod-projects",
    "prod-data",
    "prod-docs",
    "dev-projects",
    "dev-data",
    "dev-docs",
  ]) {
    await mkdir(join(rootDir, sub), { recursive: true });
  }
  const time = clock();
  const [prodDb, devDb, prodServer, devServer] = await Promise.all([
    createTestDatabase(),
    createTestDatabase(),
    startSwitchableLoopback(),
    startSwitchableLoopback(),
  ]);

  const prodAdminRow = await seedUser(prodDb.db, {
    username: "prodadmin",
    password: USER_PASS,
    isAdmin: true,
  });
  const devAdminRow = await seedUser(devDb.db, {
    username: "chief",
    password: USER_PASS,
    isAdmin: true,
  });
  const devLeadRow = await seedUser(devDb.db, {
    username: "devlead",
    password: USER_PASS,
    isAdmin: false,
  });

  const prodOidc = createFakeOidcClient();
  const oidcConfig: OidcRuntimeConfig = {
    issuer: "https://idp.prod.example.test",
    clientId: "nexus-prod-alpha",
    clientSecret: "oidc-client-secret-memory-only-32chars",
    providerName: "集团统一认证",
    scopes: "openid profile",
    redirectUri: `${prodServer.origin}/signin-oidc`,
    relayBase: "http://127.0.0.1:19443",
    autoClaimNonAdmin: false,
  };

  const devQueueTimers = queueTimers(time);
  const devApi = await composeApp({
    db: devDb.db,
    log: memoryLog().log,
    version: "9.9.9",
    runtime: "vtest",
    publicOrigin: devServer.origin,
    passwordMinLength: 8,
    projectsRoot: join(rootDir, "dev-projects"),
    dataDir: join(rootDir, "dev-data"),
    projectDocsRoot: join(rootDir, "dev-docs"),
    queue: { timers: devQueueTimers },
    now: time.now,
    faceMode: "dev",
    faceBridge: {
      mode: "dev",
      ticketTtlSeconds: 60,
      peers: [
        { nodeId: ALPHA_NODE, sharedSecret: ALPHA_SECRET, baseUrl: prodServer.origin },
        { nodeId: BETA_NODE, sharedSecret: BETA_SECRET },
      ],
    },
  });
  devServer.bindApp(devApi.app);

  const prodApi = await composeApp({
    db: prodDb.db,
    log: memoryLog().log,
    version: "9.9.9",
    runtime: "vtest",
    publicOrigin: prodServer.origin,
    passwordMinLength: 8,
    projectsRoot: join(rootDir, "prod-projects"),
    dataDir: join(rootDir, "prod-data"),
    projectDocsRoot: join(rootDir, "prod-docs"),
    now: time.now,
    faceMode: "prod",
    oidc: oidcConfig,
    oidcClient: prodOidc.client,
    faceBridge: {
      mode: "prod",
      nodeId: ALPHA_NODE,
      devBaseUrl: devServer.origin,
      devPublicOrigin: devServer.origin,
      sharedSecret: ALPHA_SECRET,
    },
  });
  prodServer.bindApp(prodApi.app);

  const loginHttp = async (origin: string, username: string) => {
    const r = await httpJson(origin, "/api/v1/auth/login", {
      method: "POST",
      body: { username, password: USER_PASS },
    });
    if (r.status !== 200 || r.cookie === "") {
      throw new Error(`登录 ${username} 失败：${String(r.status)}`);
    }
    return r.cookie;
  };

  const [prodAdminCookie, devAdminCookie, devLeadCookie] = await Promise.all([
    loginHttp(prodServer.origin, "prodadmin"),
    loginHttp(devServer.origin, "chief"),
    loginHttp(devServer.origin, "devlead"),
  ]);

  const drainAll = async (api: Composed, db: Db) => {
    for (let round = 0; round < 5; round++) {
      await api.faceBridge.service.flushOutbox();
      const pending = await db.execute(
        sql`select count(*)::int as c from face_bridge_outbox where status = 'pending' and next_attempt_at <= ${time.now().toISOString()}::timestamptz`,
      );
      if (((pending.rows[0] as { c: number } | undefined)?.c ?? 0) === 0) break;
    }
  };

  await drainAll(prodApi, prodDb.db);

  return {
    time,
    prodDb,
    devDb,
    prodServer,
    devServer,
    prodApi,
    devApi,
    prodOidc,
    prodAdmin: { id: prodAdminRow.id, cookie: prodAdminCookie },
    devAdmin: { id: devAdminRow.id, cookie: devAdminCookie },
    devLead: { id: devLeadRow.id, cookie: devLeadCookie },
    flushProdToDev: () => drainAll(prodApi, prodDb.db),
    flushDevToProd: () => drainAll(devApi, devDb.db),
    async oidcLoginOnProd(claims) {
      prodOidc.handlers.userinfo = () => ({
        sub: claims.sub,
        preferredUsername: claims.preferredUsername,
        name: claims.name,
      });
      const signin = await httpJson(prodServer.origin, "/api/v1/auth/oidc/signin");
      const loc = new URL(signin.headers.get("location") ?? "http://invalid");
      const state = loc.searchParams.get("state") ?? "";
      const cb = await httpJson(
        prodServer.origin,
        `/signin-oidc?code=oidc-${claims.sub}&state=${encodeURIComponent(state)}`,
      );
      if (cb.status !== 302 || cb.cookie === "") {
        throw new Error(`OIDC 登录失败：${String(cb.status)}`);
      }
      const me = await httpJson(prodServer.origin, "/api/v1/auth/me", { cookie: cb.cookie });
      const userId = (me.body as { user: { id: string } }).user.id;
      return { cookie: cb.cookie, userId };
    },
    async cleanup() {
      devServer.setOffline(false);
      prodServer.setOffline(false);
      await Promise.all([prodServer.close(), devServer.close()]);
      await shutdownApp(prodApi, prodDb);
      await shutdownApp(devApi, devDb);
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}
