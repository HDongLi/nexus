import { startFakeUpstream, type FakeUpstream, type FakeUpstreamOptions } from "@nexus/ai-gateway";
import type { Db } from "@nexus/db";
import { createFakeClockTimers, type FakeClock, type FakeTimers } from "@nexus/timers";
import { sql, type SQL } from "drizzle-orm";
import type { ComposeInput } from "../compose.ts";
import { boot, loginAs, seedUser, type Reply, type TestApp } from "./kit.ts";

/**
 * AI 网关集成测试公共现场（设计 P5「验收矩阵」，2026-12-06）。
 * 照 testing/inspection-stage.ts 先例组织：统一提供假上游、假时钟/定时器、隔离 env 字典、
 * 管理员/普通用户登录、管理面与中继面请求辅助及数据库/事件直读。
 */

export const DEFAULT_KEY_VAR = "AI_GATEWAY_KEY_MAIN";
export const DEFAULT_KEY_SECRET = "zq-ai-gateway-test-secret-9f2a4c";
export const ADMIN_USERNAME = "gw-admin";
export const ADMIN_PASSWORD = "gw-admin-password-1";
export const MEMBER_USERNAME = "gw-member";
export const MEMBER_PASSWORD = "gw-member-password-1";
export const START = new Date("2026-12-06T08:00:00.000Z");

export const GW = {
  config: "/api/v1/ai-gateway/config",
  providers: "/api/v1/ai-gateway/providers",
  provider: (id: string) => `/api/v1/ai-gateway/providers/${id}`,
  discoverModels: "/api/v1/ai-gateway/providers/discover-models",
  routes: "/api/v1/ai-gateway/routes",
  route: (cap: string) => `/api/v1/ai-gateway/routes/${cap}`,
  probeRoute: "/api/v1/ai-gateway/routes/probe",
  apps: "/api/v1/ai-gateway/apps",
  app: (id: string) => `/api/v1/ai-gateway/apps/${id}`,
  rotateApp: (id: string) => `/api/v1/ai-gateway/apps/${id}/rotate`,
  usage: "/api/v1/ai-gateway/usage",
  usageRecords: "/api/v1/ai-gateway/usage/records",
  health: "/api/v1/ai-gateway/health",
  capabilities: "/api/v1/ai-gateway/capabilities",
  relayModels: "/api/v1/ai-gateway/relay/models",
  chatCompletions: "/api/v1/ai-gateway/relay/chat/completions",
  embeddings: "/api/v1/ai-gateway/relay/embeddings",
  completions: "/api/v1/ai-gateway/relay/completions",
  responses: "/api/v1/ai-gateway/relay/responses",
} as const;

export interface AiGatewayStage {
  app: TestApp;
  db: Db;
  clock: FakeClock;
  timers: FakeTimers;
  fake: FakeUpstream;
  env: Record<string, string | undefined>;
  advance(ms: number): Promise<void>;
  stop(): Promise<void>;
}

export interface AiGatewayStageOptions {
  fake?: FakeUpstreamOptions;
  env?: Record<string, string | undefined>;
  limits?: ComposeInput["aiGatewayLimits"];
  aiGateway?: Omit<NonNullable<ComposeInput["aiGateway"]>, "timers" | "env">;
  reset?: boolean;
  startAt?: Date;
}

export async function resetGatewayTables(db: Db): Promise<void> {
  await db.execute(sql`delete from events where source = 'ai-gateway'`);
  await db.execute(sql`delete from ai_gateway_usage_records`);
  await db.execute(sql`delete from ai_gateway_apps`);
  await db.execute(sql`delete from ai_gateway_routes`);
  await db.execute(sql`delete from ai_gateway_config`);
  await db.execute(sql`delete from ai_gateway_providers`);
}

export async function stageAiGateway(
  db: Db,
  options: AiGatewayStageOptions = {},
): Promise<AiGatewayStage> {
  const { clock, timers } = createFakeClockTimers(options.startAt ?? START);
  if (options.reset !== false) {
    await resetGatewayTables(db);
  }
  const env: Record<string, string | undefined> =
    options.env !== undefined ? { ...options.env } : { [DEFAULT_KEY_VAR]: DEFAULT_KEY_SECRET };
  const fake = await startFakeUpstream({
    credential:
      options.fake?.credential !== undefined ? options.fake.credential : DEFAULT_KEY_SECRET,
    ...options.fake,
  });
  const app = await boot({
    db,
    clock,
    ...(options.limits === undefined ? {} : { aiGatewayLimits: options.limits }),
    aiGateway: {
      timers,
      env: (name) => env[name],
      ...options.aiGateway,
    },
  });
  return {
    app,
    db,
    clock,
    timers,
    fake,
    env,
    async advance(ms) {
      clock.tick(ms);
      await app.aiGateway.service.whenIdle();
    },
    async stop() {
      await app.aiGateway.service.shutdown();
      await app.inspection.service.shutdown();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
      await fake.close();
    },
  };
}

const adminCache = new WeakMap<Db, { cookie: string; id: string }>();

async function adminOf(stage: AiGatewayStage): Promise<{ cookie: string; id: string }> {
  const hit = adminCache.get(stage.db);
  if (hit !== undefined) return hit;
  const rows = await stage.db.execute(
    sql`select id from identity_users where username = ${ADMIN_USERNAME}`,
  );
  let id: string;
  if (rows.rows.length === 0) {
    const created = await seedUser(stage.db, {
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
      isAdmin: true,
    });
    id = created.id;
  } else {
    id = String((rows.rows[0] as { id: string }).id);
  }
  const signed = await loginAs(stage.app.app, ADMIN_USERNAME, ADMIN_PASSWORD);
  const entry = { id, cookie: signed.cookie };
  adminCache.set(stage.db, entry);
  return entry;
}

export async function adminCookie(stage: AiGatewayStage): Promise<string> {
  return (await adminOf(stage)).cookie;
}

export async function adminId(stage: AiGatewayStage): Promise<string> {
  return (await adminOf(stage)).id;
}

export async function memberCookie(
  stage: AiGatewayStage,
  username = MEMBER_USERNAME,
): Promise<string> {
  const rows = await stage.db.execute(
    sql`select 1 from identity_users where username = ${username}`,
  );
  if (rows.rows.length === 0) {
    await seedUser(stage.db, { username, password: MEMBER_PASSWORD, isAdmin: false });
  }
  return (await loginAs(stage.app.app, username, MEMBER_PASSWORD)).cookie;
}

export async function callAdmin(
  stage: AiGatewayStage,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string | undefined;
    requestId?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> {
  const cookie = "cookie" in options ? options.cookie : await adminCookie(stage);
  const headers: Record<string, string> = { host: "127.0.0.1:4261", ...options.headers };
  if (cookie !== undefined) headers.cookie = cookie;
  if (options.requestId !== undefined) headers["x-request-id"] = options.requestId;
  const init: RequestInit = { method: options.method ?? "GET", headers };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await stage.app.app.request(path, init);
  const text = await res.text();
  const parsed = text === "" ? undefined : (JSON.parse(text) as unknown);
  return {
    status: res.status,
    headers: res.headers,
    body: parsed,
    error: (parsed as { error?: Reply["error"] } | undefined)?.error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

/** 发起应用侧中继请求，返回原始 Response（用于 SSE 流式与状态码断言）。 */
export function callRelayRaw(
  stage: AiGatewayStage,
  path: string,
  options: {
    method?: string;
    token?: string | undefined;
    authorization?: string | undefined;
    body?: unknown;
    rawBody?: string | ReadableStream<Uint8Array>;
    headers?: Record<string, string>;
    requestId?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Response> | Response {
  const headers: Record<string, string> = { host: "127.0.0.1:4261", ...options.headers };
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  else if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.requestId !== undefined) headers["x-request-id"] = options.requestId;
  const init: RequestInit & { duplex?: "half" } = {
    method: options.method ?? "POST",
    headers,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  if (options.rawBody !== undefined) {
    init.body = options.rawBody;
    if (typeof options.rawBody !== "string") init.duplex = "half";
  } else if (options.body !== undefined) {
    headers["content-type"] ??= "application/json";
    init.body = JSON.stringify(options.body);
  }
  return stage.app.app.request(path, init);
}

/** 快速配好：主供应商（指向 fake）、设为缺省、启用网关、配置 text 路由、签发 demo-app 令牌。 */
export async function setupReadyGateway(
  stage: AiGatewayStage,
  opts: {
    models?: string[];
    supportsStreamUsage?: boolean;
    strictModels?: boolean;
    quotaDaily?: number | null;
    routeParams?: { temperature?: number; top_p?: number; max_tokens?: number };
    apiKeyEnvVar?: string;
  } = {},
): Promise<{ providerId: string; appId: string; token: string }> {
  const p = await callAdmin(stage, GW.providers, {
    method: "POST",
    body: {
      slug: "main",
      name: "主上游",
      baseUrl: stage.fake.url,
      apiKeyEnvVar: opts.apiKeyEnvVar ?? DEFAULT_KEY_VAR,
      supportsStreamUsage: opts.supportsStreamUsage ?? true,
      models: opts.models ?? ["fake-text-v1", "fake-vision-v1", "fake-embed-v1"],
    },
  });
  const providerId = (p.body as { provider: { id: string } }).provider.id;
  await callAdmin(stage, GW.config, {
    method: "PATCH",
    body: {
      enabled: true,
      defaultProviderId: providerId,
      ...(opts.strictModels === undefined ? {} : { strictModels: opts.strictModels }),
    },
  });
  await callAdmin(stage, GW.route("text"), {
    method: "PUT",
    body: {
      model: "fake-text-v1",
      providerId,
      ...(opts.routeParams === undefined ? {} : { params: opts.routeParams }),
    },
  });
  await stage.app.aiGateway.service.whenIdle();
  const appRes = await callAdmin(stage, GW.apps, {
    method: "POST",
    body: {
      appSlug: "demo-app",
      displayName: "示例应用",
      ...(opts.quotaDaily === undefined ? {} : { quotaDaily: opts.quotaDaily }),
    },
  });
  const created = appRes.body as { app: { id: string }; token: string };
  return { providerId, appId: created.app.id, token: created.token };
}

export interface GatewayEventRow {
  id: number;
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

export async function gatewayEvents(db: Db, type?: string): Promise<GatewayEventRow[]> {
  const conds: SQL[] = [sql`source = 'ai-gateway'`];
  if (type !== undefined) conds.push(sql`type = ${type}`);
  const rows = await db.execute(
    sql`select id, type, source, subject, payload, trace_id from events where ${sql.join(conds, sql` and `)} order by id`,
  );
  return rows.rows as unknown as GatewayEventRow[];
}

export async function usageTableRows(db: Db): Promise<Array<Record<string, unknown>>> {
  const rows = await db.execute(sql`select * from ai_gateway_usage_records order by id`);
  return rows.rows as Array<Record<string, unknown>>;
}
