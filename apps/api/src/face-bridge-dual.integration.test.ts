import { sha256Hex } from "@nexus/face-bridge";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALPHA_NODE,
  ALPHA_SECRET,
  BETA_NODE,
  BETA_SECRET,
  USER_PASS,
  createDualBridgeWorld,
  httpJson,
  signedM2mCall,
  type DualBridgeWorld,
} from "./testing/face-bridge-stage.ts";

/**
 * 双独立 PGlite + 真实 127.0.0.1 HTTP 跨面协同桥集成测试（上半部：面路由隔离 + 场景 A & B；2026-12-10 T-0117，设计 2B §6）。
 * 场景 C（跨面意见双向流转与剥离 internal 备注）与场景 D（对端离线退避追平）在姊妹文件 face-bridge-dual-feedback.integration.test.ts，守住 400 行红线。
 */

const HEAVY = 90_000;

let world: DualBridgeWorld;

beforeAll(async () => {
  world = await createDualBridgeWorld();
}, HEAVY);

afterAll(async () => {
  await world?.cleanup();
});

function extractTicketFromRedirect(redirectUrl: string): {
  pathname: string;
  ticket: string;
  next: string;
} {
  const parsed = new URL(redirectUrl);
  expect(parsed.search).toBe("");
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  return {
    pathname: parsed.pathname,
    ticket: hashParams.get("ticket") ?? "",
    next: hashParams.get("next") ?? "",
  };
}

describe("场景 A & B：无口令名单同步、封禁联动、60s 单次换票与强防夺权红线", () => {
  it(
    "本地账号与 OIDC 账号同步至 Dev 无口令在场、协作者赋权、封禁联动吊销 Cookie/PAT、原生与异源账号防夺权对抗、HMAC/Nonce 防重放",
    async () => {
      const prodOrigin = world.prodServer.origin;
      const devOrigin = world.devServer.origin;

      // 1. Prod 新建本地账号 alice（含密码）与企业 OIDC 首登账号 bob
      const createAlice = await httpJson(prodOrigin, "/api/v1/users", {
        method: "POST",
        cookie: world.prodAdmin.cookie,
        body: { username: "alice", password: USER_PASS, displayName: "爱丽丝" },
      });
      expect(createAlice.status).toBe(201);
      const prodAliceId = (createAlice.body as { account: { id: string } }).account.id;
      const aliceProdLogin = await httpJson(prodOrigin, "/api/v1/auth/login", {
        method: "POST",
        body: { username: "alice", password: USER_PASS },
      });
      expect(aliceProdLogin.status).toBe(200);

      const bobProd = await world.oidcLoginOnProd({
        sub: "oidc-sub-bob",
        preferredUsername: "bob",
        name: "鲍勃",
      });
      await world.flushProdToDev();

      // 核验 devDb.identity_users：alice 与 bob 均为无口令、非管理员、source_node='prod-alpha'
      const devUsersRows = (
        await world.devDb.db.execute(
          sql`select id, username, password_hash, is_admin, disabled_at, source_node, synced_at
              from identity_users where username in ('alice', 'bob') order by username`,
        )
      ).rows as Array<Record<string, unknown>>;
      expect(devUsersRows).toHaveLength(2);
      for (const row of devUsersRows) {
        expect(row.password_hash).toBeNull();
        expect(row.is_admin).toBe(false);
        expect(row.disabled_at).toBeNull();
        expect(row.source_node).toBe(ALPHA_NODE);
        expect(row.synced_at).not.toBeNull();
      }
      const devAliceId = devUsersRows[0]!.id as string;

      const syncedList = await httpJson(devOrigin, "/api/v1/bridge/synced-users", {
        cookie: world.devLead.cookie,
      });
      expect(syncedList.status).toBe(200);
      const syncedPairs = (
        syncedList.body as { users: Array<{ username: string; sourceNode: string }> }
      ).users.map((u) => [u.username, u.sourceNode]);
      expect(syncedPairs).toContainEqual(["alice", ALPHA_NODE]);
      expect(syncedPairs).toContainEqual(["bob", ALPHA_NODE]);

      // 2. 工程管理员在 Dev 新建工程并将同步账号 alice 赋权为 editor 协作者
      const createDevProj = await httpJson(devOrigin, "/api/v1/projects", {
        method: "POST",
        cookie: world.devLead.cookie,
        body: { slug: "core-engine", displayName: "核心引擎" },
      });
      expect(createDevProj.status).toBe(201);
      const coreProjId = (createDevProj.body as { project: { id: string } }).project.id;

      const grantEditor = await httpJson(
        devOrigin,
        `/api/v1/projects/${coreProjId}/collaborators`,
        {
          method: "PUT",
          cookie: world.devLead.cookie,
          body: { userIds: [world.devLead.id, devAliceId] },
        },
      );
      expect(grantEditor.status).toBe(200);

      // 3. alice 走单点换票登录 Dev，验证协作者权限与签发 Git PAT，随后在 Prod 停用联动切断
      const aliceTicketRes = await httpJson(prodOrigin, "/api/v1/bridge/sso-tickets", {
        method: "POST",
        cookie: aliceProdLogin.cookie,
        body: { nextPath: "/projects" },
      });
      expect(aliceTicketRes.status).toBe(201);
      expect(aliceTicketRes.headers.get("cache-control")).toContain("no-store");
      const aliceParsed = extractTicketFromRedirect(
        (aliceTicketRes.body as { redirectUrl: string }).redirectUrl,
      );
      expect(aliceParsed.pathname).toBe("/bridge/login");
      expect(aliceParsed.next).toBe("/projects");

      const aliceExchange = await httpJson(devOrigin, "/api/v1/bridge/sso-exchange", {
        method: "POST",
        body: { ticket: aliceParsed.ticket },
      });
      expect(aliceExchange.status).toBe(200);
      expect(aliceExchange.headers.get("cache-control")).toContain("no-store");
      const aliceDevCookie = aliceExchange.cookie;

      expect(
        (await httpJson(devOrigin, `/api/v1/projects/${coreProjId}`, { cookie: aliceDevCookie }))
          .status,
      ).toBe(200);

      const patRes = await httpJson(devOrigin, "/api/v1/access-tokens", {
        method: "POST",
        cookie: aliceDevCookie,
        body: { name: "alice-dev-git" },
      });
      expect(patRes.status).toBe(201);
      const alicePat = (patRes.body as { secret: string }).secret;

      const gitBefore = await fetch(
        `${devOrigin}/git/core-engine.git/info/refs?service=git-upload-pack`,
        { headers: { authorization: `Bearer ${alicePat}` } },
      );
      expect(gitBefore.status).not.toBe(401);

      // 在 Prod 停用 alice → 推送至 Dev → Dev 会话与 Git PAT 秒级失效回 401
      const disableAlice = await httpJson(prodOrigin, `/api/v1/users/${prodAliceId}/disable`, {
        method: "POST",
        cookie: world.prodAdmin.cookie,
      });
      expect(disableAlice.status).toBe(200);
      await world.flushProdToDev();

      const devAliceAfter = (
        await world.devDb.db.execute(
          sql`select disabled_at from identity_users where id = ${devAliceId}`,
        )
      ).rows[0] as { disabled_at: string | null };
      expect(devAliceAfter.disabled_at).not.toBeNull();
      expect(
        (await httpJson(devOrigin, "/api/v1/auth/me", { cookie: aliceDevCookie })).status,
      ).toBe(401);
      const gitAfter = await fetch(
        `${devOrigin}/git/core-engine.git/info/refs?service=git-upload-pack`,
        { headers: { authorization: `Bearer ${alicePat}` } },
      );
      expect(gitAfter.status).toBe(401);

      // 4. 场景 B：bob 60s 一次性换票、库内仅存 SHA-256、重放与超期均 401、防开放重定向
      const bobSso = await httpJson(prodOrigin, "/api/v1/bridge/sso-tickets", {
        method: "POST",
        cookie: bobProd.cookie,
        body: { nextPath: "https://evil.example/steal" },
      });
      expect(bobSso.status).toBe(201);
      const bobParsed = extractTicketFromRedirect(
        (bobSso.body as { redirectUrl: string }).redirectUrl,
      );
      expect(bobParsed.next).toBe("/dev");

      const ticketRows = (
        await world.devDb.db.execute(sql`select ticket_hash from face_bridge_tickets`)
      ).rows as Array<{ ticket_hash: string }>;
      expect(ticketRows.map((r) => r.ticket_hash)).toEqual([sha256Hex(bobParsed.ticket)]);
      expect(ticketRows[0]!.ticket_hash).not.toContain(bobParsed.ticket);

      const bobEx1 = await httpJson(devOrigin, "/api/v1/bridge/sso-exchange", {
        method: "POST",
        body: { ticket: bobParsed.ticket },
      });
      expect(bobEx1.status).toBe(200);
      expect((bobEx1.body as { nextPath: string }).nextPath).toBe("/dev");
      const bobMe = await httpJson(devOrigin, "/api/v1/auth/me", { cookie: bobEx1.cookie });
      expect(bobMe.status).toBe(200);
      expect((bobMe.body as { user: { username: string } }).user.username).toBe("bob");
      const bridgeSess = (
        await world.devDb.db.execute(
          sql`select auth_method from identity_sessions where user_id = ${(bobMe.body as { user: { id: string } }).user.id}`,
        )
      ).rows as Array<{ auth_method: string }>;
      expect(bridgeSess.map((s) => s.auth_method)).toContain("bridge");

      const bobExReplay = await httpJson(devOrigin, "/api/v1/bridge/sso-exchange", {
        method: "POST",
        body: { ticket: bobParsed.ticket },
      });
      expect(bobExReplay.status).toBe(401);
      expect(bobExReplay.error?.code).toBe("bridge_ticket_invalid");

      const bobSsoExp = await httpJson(prodOrigin, "/api/v1/bridge/sso-tickets", {
        method: "POST",
        cookie: bobProd.cookie,
        body: {},
      });
      const expTicket = extractTicketFromRedirect(
        (bobSsoExp.body as { redirectUrl: string }).redirectUrl,
      ).ticket;
      world.time.tick(61_000);
      const bobExLate = await httpJson(devOrigin, "/api/v1/bridge/sso-exchange", {
        method: "POST",
        body: { ticket: expTicket },
      });
      expect(bobExLate.status).toBe(401);
      expect(bobExLate.error?.code).toBe("bridge_ticket_invalid");

      // 5. 防夺权对抗：名单同步与签票均严禁覆盖或冒用 Dev 原生管理员（source_node IS NULL）与异源节点账号
      const nowSec = () => Math.floor(world.time.now().getTime() / 1000);
      await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/roster", {
        nodeId: BETA_NODE,
        secret: BETA_SECRET,
        timestampSeconds: nowSec(),
        body: {
          users: [
            {
              username: "betaguy",
              displayName: "Beta 成员",
              status: "active",
              sourceNode: BETA_NODE,
            },
          ],
        },
      });

      const forgedRoster = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/roster", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: nowSec(),
        body: {
          users: [
            {
              username: "chief",
              displayName: "篡改原生管理员",
              status: "disabled",
              sourceNode: ALPHA_NODE,
            },
            {
              username: "betaguy",
              displayName: "篡改异源成员",
              status: "disabled",
              sourceNode: ALPHA_NODE,
            },
          ],
        },
      });
      expect(forgedRoster.status).toBe(200);
      expect(forgedRoster.body).toEqual({ synced: 0, skippedLocal: 1, skippedPeerConflict: 1 });
      expect(
        (await httpJson(devOrigin, "/api/v1/auth/me", { cookie: world.devAdmin.cookie })).status,
      ).toBe(200);

      await world.devDb.db.execute(sql`delete from face_bridge_tickets`);
      for (const [uname, expectedCode] of [
        ["chief", "bridge_account_conflict"],
        ["betaguy", "bridge_account_conflict"],
        ["alice", "bridge_user_disabled"],
      ] as const) {
        const res = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/tickets", {
          nodeId: ALPHA_NODE,
          secret: ALPHA_SECRET,
          timestampSeconds: nowSec(),
          body: { username: uname, displayName: uname, sourceNode: ALPHA_NODE, nextPath: "/dev" },
        });
        expect(res.status, uname).toBe(403);
        expect(res.error?.code, uname).toBe(expectedCode);
      }

      const mismatchNode = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/tickets", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: nowSec(),
        body: { username: "bob", displayName: "鲍勃", sourceNode: BETA_NODE, nextPath: "/dev" },
      });
      expect(mismatchNode.status).toBe(403);
      expect(mismatchNode.error?.code).toBe("bridge_node_mismatch");

      const zeroTickets = (
        await world.devDb.db.execute(sql`select count(*)::int as c from face_bridge_tickets`)
      ).rows[0] as { c: number };
      expect(zeroTickets.c).toBe(0);

      // 6. HMAC 篡改、Nonce 重放与 > 300s 超窗均在 faceBridgeM2mGuard 回 401
      const tampered = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/tickets", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: nowSec(),
        overrideSignature: `v1=${"f".repeat(64)}`,
        body: { username: "bob", displayName: "鲍勃", sourceNode: ALPHA_NODE, nextPath: "/dev" },
      });
      expect(tampered.status).toBe(401);
      expect(tampered.error?.code).toBe("bridge_signature_invalid");

      const fixedNonce = "replay-nonce-check-0001";
      const okOnce = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/roster", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: nowSec(),
        nonce: fixedNonce,
        body: {
          users: [
            { username: "bob", displayName: "鲍勃", status: "active", sourceNode: ALPHA_NODE },
          ],
        },
      });
      expect(okOnce.status).toBe(200);
      const replayed = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/roster", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: nowSec(),
        nonce: fixedNonce,
        body: {
          users: [
            { username: "bob", displayName: "鲍勃", status: "active", sourceNode: ALPHA_NODE },
          ],
        },
      });
      expect(replayed.status).toBe(401);
      expect(replayed.error?.code).toBe("bridge_replay_detected");

      const expiredSig = await signedM2mCall(devOrigin, "/api/v1/bridge/m2m/roster", {
        nodeId: ALPHA_NODE,
        secret: ALPHA_SECRET,
        timestampSeconds: nowSec() - 305,
        body: {
          users: [
            { username: "bob", displayName: "鲍勃", status: "active", sourceNode: ALPHA_NODE },
          ],
        },
      });
      expect(expiredSig.status).toBe(401);
      expect(expiredSig.error?.code).toBe("bridge_signature_expired");
    },
    HEAVY,
  );
});
