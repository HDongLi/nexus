import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GW,
  adminCookie,
  callAdmin,
  callRelayRaw,
  gatewayEvents,
  memberCookie,
  setupReadyGateway,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 路由闸、管理权限、旧路径退役与零服务器路径外露集成验收（GW-02、GW-03、GW-04、GW-05，2026-12-06）。
 */

let database: DatabaseHandle;
let stage: AiGatewayStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageAiGateway(database.db);
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

const SAMPLE_UUID = "10000000-0000-4000-8000-000000000001";

const ADMIN_ROUTES: Array<{ method: string; path: string; body?: unknown }> = [
  { method: "GET", path: GW.config },
  { method: "PATCH", path: GW.config, body: { enabled: true } },
  { method: "GET", path: GW.providers },
  {
    method: "POST",
    path: GW.providers,
    body: { slug: "p", name: "P", baseUrl: "http://127.0.0.1:9/v1" },
  },
  { method: "PATCH", path: GW.provider(SAMPLE_UUID), body: { name: "P2" } },
  { method: "DELETE", path: GW.provider(SAMPLE_UUID) },
  { method: "POST", path: GW.discoverModels, body: { baseUrl: "http://127.0.0.1:9/v1" } },
  { method: "GET", path: GW.routes },
  { method: "PUT", path: GW.route("text"), body: { model: "m1" } },
  { method: "DELETE", path: GW.route("text") },
  { method: "POST", path: GW.probeRoute, body: { model: "m1" } },
  { method: "GET", path: GW.apps },
  { method: "POST", path: GW.apps, body: { appSlug: "demo" } },
  { method: "PATCH", path: GW.app(SAMPLE_UUID), body: { displayName: "Demo" } },
  { method: "POST", path: GW.rotateApp(SAMPLE_UUID) },
  { method: "DELETE", path: GW.app(SAMPLE_UUID) },
  { method: "GET", path: GW.usage },
  { method: "GET", path: GW.usageRecords },
  { method: "GET", path: GW.health },
];

describe("管理面严格限管理员与普通组成员拦截（GW-04）", () => {
  it("全部 19 条管理路由：未登录回 401，普通用户与普通用户组成员回 403 且 0 次上游请求", async () => {
    const cookieAdmin = await adminCookie(stage);
    const cookieMember = await memberCookie(stage, "gw-group-member");
    // 将该普通用户加入一个普通用户组，防旧台账 BUG-2026-11-09-138 重现
    const groupRes = await callAdmin(stage, "/api/v1/groups", {
      method: "POST",
      cookie: cookieAdmin,
      body: { name: "gw-regular-group" },
    });
    expect(groupRes.status).toBe(201);
    const groupId = (groupRes.body as { group: { id: string } }).group.id;
    const memberRows = await stage.db.execute(
      sql`select id from identity_users where username = 'gw-group-member'`,
    );
    const memberId = String((memberRows.rows[0] as { id: string }).id);
    const addMember = await callAdmin(stage, `/api/v1/groups/${groupId}/members`, {
      method: "PUT",
      cookie: cookieAdmin,
      body: { userIds: [memberId] },
    });
    expect(addMember.status).toBe(200);

    const beforeCalls = stage.fake.requests.length;
    for (const route of ADMIN_ROUTES) {
      const unauth = await callAdmin(stage, route.path, {
        method: route.method,
        body: route.body,
        cookie: undefined,
      });
      expect(unauth.status, `unauth ${route.method} ${route.path}`).toBe(401);
      expect(unauth.error?.code).toBe("auth_required");

      const forbidden = await callAdmin(stage, route.path, {
        method: route.method,
        body: route.body,
        cookie: cookieMember,
      });
      expect(forbidden.status, `member ${route.method} ${route.path}`).toBe(403);
      expect(forbidden.error?.code).toBe("auth_forbidden");
    }
    expect(stage.fake.requests.length).toBe(beforeCalls);
  });
});

describe("严格入参、禁收明文密钥与旧路径 404（GW-02、GW-03）", () => {
  it("写接口注入 apiKey/secret/NUL 均回 400 invalid_request 且不写库、不发事件", async () => {
    const eventsBefore = (await gatewayEvents(stage.db)).length;
    for (const bad of [
      { path: GW.config, method: "PATCH", body: { enabled: true, apiKey: "sk-1" } },
      {
        path: GW.providers,
        method: "POST",
        body: { slug: "bad", name: "Bad", baseUrl: stage.fake.url, secret: "x" },
      },
      {
        path: GW.providers,
        method: "POST",
        body: { slug: "bad2", name: "bad\u0000name", baseUrl: stage.fake.url },
      },
      { path: GW.route("text"), method: "PUT", body: { model: "m1", token: "x" } },
      { path: GW.apps, method: "POST", body: { appSlug: "demo", password: "x" } },
    ]) {
      const reply = await callAdmin(stage, bad.path, { method: bad.method, body: bad.body });
      expect(reply.status, `${bad.method} ${bad.path}`).toBe(400);
      expect(reply.error?.code).toBe("invalid_request");
      expect(Array.isArray(reply.error?.details?.issues)).toBe(true);
    }
    expect((await gatewayEvents(stage.db)).length).toBe(eventsBefore);
  });

  it("旧版 /api/ai-gateway/*（含 R152 providers/test）及未知中继子路径回 404 not_found", async () => {
    for (const [method, path] of [
      ["GET", "/api/ai-gateway/config"],
      ["POST", "/api/ai-gateway/providers/test"],
      ["POST", "/api/ai-gateway/relay/chat/completions"],
      ["POST", "/api/v1/ai-gateway/relay/admin"],
      ["GET", "/api/v1/ai-gateway/relay/unknown"],
      ["POST", "/api/v1/ai-gateway/relay/chat/../../config"],
    ] as const) {
      const reply = await callAdmin(stage, path, { method });
      expect(reply.status, `${method} ${path}`).toBe(404);
      expect(reply.error?.code).toBe("not_found");
    }
  });

  it("全部响应与事件均不泄露服务器绝对路径或 usage_file（GW-05）", async () => {
    const { token } = await setupReadyGateway(stage);
    const replies = [
      await callAdmin(stage, GW.config),
      await callAdmin(stage, GW.providers),
      await callAdmin(stage, GW.routes),
      await callAdmin(stage, GW.apps),
      await callAdmin(stage, GW.health),
      await callAdmin(stage, GW.usage),
      await callAdmin(stage, GW.usageRecords),
    ];
    const capRes = await callRelayRaw(stage, GW.capabilities, { method: "GET", token });
    const relayRes = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [{ role: "user", content: "hi" }] },
    });
    const serialized = JSON.stringify({
      replies: replies.map((r) => r.body),
      cap: await capRes.text(),
      relay: await relayRes.text(),
      events: await gatewayEvents(stage.db),
    });
    expect(serialized).not.toContain("usage_file");
    expect(serialized).not.toContain("usageFile");
    expect(serialized).not.toContain(".jsonl");
    expect(serialized).not.toContain("nexus-api-tests-");
  });
});
