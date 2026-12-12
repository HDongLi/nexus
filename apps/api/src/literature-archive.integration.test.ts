import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { PAGE_ORIGIN, call, clock, createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  clearWave3Tables,
  mountWave3Face,
  seedWave3Actors,
  withThreeWave3Faces,
} from "./testing/wave3-stage.ts";

/**
 * 纯粹文献馆 R223 Bearer 入库（鉴权/限体/限频/幂等/UTF-8/脱敏）、/why 四层因果溯源、
 * 人工现实反馈打标与部署面隔离集成测试（2026-12-10 T-0120，设计 3A §4）。
 */

const TOKENS_URL = "/api/v1/literature/tokens";
const INGEST_URL = "/api/v1/literature/ingest";
const COMPAT_EVENT_URL = "/api/event";
const CASES_URL = "/api/v1/literature/cases";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearWave3Tables(database);
});

describe("NEXUS_FACE_MODE 部署面隔离（prod 面全部 13 条文献馆与 /api/event 路由回 404）", () => {
  it("all/dev 正常服务且 /api/event 带 Cache-Control: no-store；prod 面即使持有效 Bearer 亦回 404", async () => {
    const root = await roots.fresh();
    await withThreeWave3Faces(
      database.db,
      root,
      "lit-admin",
      async ({ allM, devM, prodM, cookie }) => {
        const issued = await call(allM.composed.app, TOKENS_URL, {
          method: "POST",
          cookie,
          body: { source: "kuma-bridge", name: "bridge-1" },
        });
        expect(issued.status).toBe(201);
        const { token, secret } = issued.body as { token: { id: string }; secret: string };

        const compatAll = await call(allM.composed.app, COMPAT_EVENT_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}` },
          body: { externalId: "ev-all-1", kind: "kuma.host.down", title: "节点断连告警" },
        });
        expect(compatAll.status).toBe(201);
        expect(compatAll.headers.get("cache-control")).toBe("no-store");

        const ingestDev = await call(devM.composed.app, INGEST_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}` },
          body: { externalId: "ev-dev-1", kind: "kuma.host.down", title: "开发面入库校验" },
        });
        expect(ingestDev.status).toBe(201);
        expect(ingestDev.headers.get("cache-control")).toBe("no-store");

        for (const probe of [
          {
            method: "POST",
            path: COMPAT_EVENT_URL,
            headers: { authorization: `Bearer ${secret}` },
            body: { externalId: "p1", kind: "k", title: "t" },
          },
          {
            method: "POST",
            path: INGEST_URL,
            headers: { authorization: `Bearer ${secret}` },
            body: { externalId: "p2", kind: "k", title: "t" },
          },
          { method: "GET", path: "/api/v1/literature/facets", cookie },
          { method: "GET", path: CASES_URL, cookie },
          { method: "GET", path: `${CASES_URL}/${randomUUID()}`, cookie },
          { method: "GET", path: `${CASES_URL}/${randomUUID()}/why`, cookie },
          {
            method: "PUT",
            path: `${CASES_URL}/${randomUUID()}/feedback`,
            cookie,
            body: { verdict: "valid" },
          },
          {
            method: "PATCH",
            path: `${CASES_URL}/${randomUUID()}/taxonomy`,
            cookie,
            body: { intentGenre: "governance" },
          },
          { method: "GET", path: TOKENS_URL, cookie },
          { method: "POST", path: TOKENS_URL, cookie, body: { source: "kuma-bridge", name: "p" } },
          { method: "PATCH", path: `${TOKENS_URL}/${token.id}`, cookie, body: { name: "p2" } },
          { method: "POST", path: `${TOKENS_URL}/${token.id}/rotate`, cookie },
          { method: "DELETE", path: `${TOKENS_URL}/${token.id}`, cookie },
        ]) {
          const res = await call(prodM.composed.app, probe.path, {
            method: probe.method,
            ...(probe.cookie === undefined ? {} : { cookie: probe.cookie }),
            ...(probe.headers === undefined ? {} : { headers: probe.headers }),
            ...(probe.body === undefined ? {} : { body: probe.body }),
          });
          expect(res.status, `prod ${probe.method} ${probe.path}`).toBe(404);
          expect(res.error?.code).toBe("not_found");
        }
      },
    );
  });
});

describe("R223 Bearer 鉴权/限体/限频/幂等/UTF-8/9 类脱敏、/why 四层溯源与两级管理员打标", () => {
  it("完整跑通令牌生命周期、401 零读体、413 限体、429 限频、UTF-8 中文、凭据脱敏、/why 溯源与打标权限", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-10T12:00:00.000Z"));
    const mounted = await mountWave3Face(database.db, "all", root, {
      time: clk,
      maxBodyBytes: 2_048,
    });
    const { app, eventLog } = mounted.composed;

    try {
      const { chiefCookie, aliceCookie, bobCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        { prefix: "arc", slug: "pay-core" },
      );

      expect((await call(app, TOKENS_URL, { cookie: aliceCookie })).status).toBe(403);

      const createdTok = await call(app, TOKENS_URL, {
        method: "POST",
        cookie: chiefCookie,
        body: { source: "kuma-bridge", name: "华北监控探针", rateLimitPerMinute: 3, dailyLimit: 5 },
      });
      expect(createdTok.status).toBe(201);
      const { token, secret } = createdTok.body as { token: { id: string }; secret: string };
      expect(secret.startsWith("nx_lit_")).toBe(true);
      expect(secret.length).toBe(50);

      const rawTokenRows = JSON.stringify(
        (await database.db.execute(sql`select * from literature_source_tokens`)).rows,
      );
      expect(rawTokenRows).not.toContain(secret);

      // 1) 未授权 / 静态三段 HMAC 票 / 非可见 ASCII 头：即使请求体超 2048 字节仍在读体前直接回 401（零读体）
      const oversizedJson = JSON.stringify({
        externalId: "big-1",
        kind: "kuma.service.down",
        title: "超体测试",
        summary: "汉".repeat(1_500),
      });
      for (const badAuth of [
        undefined,
        "Bearer 1700000000.nonce.static-hmac-ticket",
        "Bearer nx_lit_wrong_token_value_1234567890",
        "Bearer nx_lit_\u00ff\u00fe_non_ascii",
      ]) {
        const rawRes = await app.request(COMPAT_EVENT_URL, {
          method: "POST",
          headers: {
            host: new URL(PAGE_ORIGIN).host,
            "content-type": "application/json",
            ...(badAuth === undefined ? {} : { authorization: badAuth }),
          },
          body: oversizedJson,
        });
        expect(rawRes.status, String(badAuth)).toBe(401);
        expect(((await rawRes.json()) as { error?: { code?: string } }).error?.code).toBe(
          "literature_token_invalid",
        );
      }

      // 2) 有效令牌 + 超上限请求体 → 413 literature_payload_too_large
      const tooLargeRes = await app.request(COMPAT_EVENT_URL, {
        method: "POST",
        headers: {
          host: new URL(PAGE_ORIGIN).host,
          "content-type": "application/json",
          authorization: `Bearer ${secret}`,
        },
        body: oversizedJson,
      });
      expect(tooLargeRes.status).toBe(413);
      expect(((await tooLargeRes.json()) as { error?: { code?: string } }).error?.code).toBe(
        "literature_payload_too_large",
      );

      // 3) 首次有效入库：完整保留 UTF-8 中文 + 9 类凭据同步脱敏 + 发射 literature.telemetry.ingested
      const leakedGhToken = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`;
      const caseKey = "kuma:service:cn-north:pay-core";
      const firstIngest = await call(app, COMPAT_EVENT_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: {
          externalId: "kuma-pay-down-1",
          kind: "kuma.service.down",
          severity: "critical",
          correlationKey: caseKey,
          projectSlug: "pay-core",
          hostNode: "cn-north",
          title: "生产节点「华北主站」上的服务「支付核心」连续两次探测无响应",
          summary: `数据库连接池耗尽，调试日志含 ${leakedGhToken}`,
          attributes: { serviceLabel: "支付核心", envDump: `GITHUB_TOKEN=${leakedGhToken}` },
        },
      });
      expect(firstIngest.status).toBe(201);
      const firstBody = firstIngest.body as {
        entryId: number;
        caseId: string;
        caseKey: string;
        deduplicated: boolean;
        redacted: boolean;
      };
      expect(firstBody).toMatchObject({ deduplicated: false, redacted: true, caseKey });

      // 4) (source, externalId) 幂等去重：回 200 deduplicated: true 且不重发事件
      const dupIngest = await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: { externalId: "kuma-pay-down-1", kind: "kuma.service.down", title: "网络重传副本" },
      });
      expect(dupIngest.status).toBe(200);
      expect(dupIngest.body).toMatchObject({
        entryId: firstBody.entryId,
        caseId: firstBody.caseId,
        deduplicated: true,
      });
      expect(
        (
          await database.db.execute(
            sql`select 1 from events where type = 'literature.telemetry.ingested'`,
          )
        ).rows,
      ).toHaveLength(1);

      // 5) 安检 blocked 拦截回 422；第 4 次请求触发每分钟限频 429 并返回 Retry-After
      const blockedRes = await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: {
          externalId: "kuma-pay-blocked",
          kind: "kuma.service.down",
          title: "STRICT_BLOCK_PAYLOAD",
        },
      });
      expect(blockedRes.status).toBe(422);
      expect(blockedRes.error?.code).toBe("literature_text_blocked");

      const rateLimited = await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: { externalId: "kuma-pay-rate", kind: "kuma.service.down", title: "触发分钟限频 429" },
      });
      expect(rateLimited.status).toBe(429);
      expect(rateLimited.error?.code).toBe("literature_rate_limited");
      expect(Number(rateLimited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

      // 6) 轮换令牌后旧明文立即 401
      clk.tick(65_000);
      const rotated = await call(app, `${TOKENS_URL}/${token.id}/rotate`, {
        method: "POST",
        cookie: chiefCookie,
      });
      expect(rotated.status).toBe(200);
      const newSecret = (rotated.body as { secret: string }).secret;
      expect(
        (
          await call(app, COMPAT_EVENT_URL, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}` },
            body: { externalId: "old-tok", kind: "kuma.service.recovered", title: "旧令牌失效" },
          })
        ).status,
      ).toBe(401);

      // 7) 归并 L2 与 L4 事件，验证 /why 四层溯源与两级管理员人工反馈打标
      await eventLog.emit({
        type: "cybernetics.evaluation.recorded",
        source: "cybernetics",
        payload: {
          caseKey,
          projectId: proj.id,
          ruleId: "kuma-service-down-diagnose",
          ruleVersion: 2,
          verdict: "auto_executed",
          detail: "三道熔断通过，自动唤醒排障沙盒",
        },
        occurredAt: clk.now().toISOString(),
      });
      await eventLog.emit({
        type: "sessions.receipt.recorded",
        source: "sessions",
        payload: {
          caseKey,
          receiptSeq: 1,
          sessionId: randomUUID(),
          projectId: proj.id,
          sandboxId: randomUUID(),
          audience: "user",
          status: "blocked",
          asksCount: 2,
          emitsCount: 0,
        },
        occurredAt: clk.now().toISOString(),
      });

      expect(
        (await call(app, `${CASES_URL}/${firstBody.caseId}`, { cookie: eveCookie })).status,
      ).toBe(404);
      const bobWhy = await call(app, `${CASES_URL}/${firstBody.caseId}/why`, { cookie: bobCookie });
      expect(bobWhy.status).toBe(200);
      const layers = (
        bobWhy.body as {
          layers: {
            signal: unknown[];
            judgment: unknown[];
            decision: unknown[];
            outcome: unknown[];
          };
        }
      ).layers;
      expect(layers.signal.length).toBeGreaterThanOrEqual(1);
      expect(layers.judgment.length).toBeGreaterThanOrEqual(1);
      expect(layers.decision.length).toBeGreaterThanOrEqual(1);
      expect(layers.outcome.length).toBeGreaterThanOrEqual(1);

      const bobTag = await call(app, `${CASES_URL}/${firstBody.caseId}/feedback`, {
        method: "PUT",
        cookie: bobCookie,
        body: { verdict: "valid", note: "协作者无权标注" },
      });
      expect(bobTag.status).toBe(403);
      expect(bobTag.error?.code).toBe("literature_forbidden");

      const aliceTag = await call(app, `${CASES_URL}/${firstBody.caseId}/feedback`, {
        method: "PUT",
        cookie: aliceCookie,
        body: { verdict: "valid", note: "已确认连接池泄漏并发布修复" },
      });
      expect(aliceTag.status).toBe(200);

      const searchRes = await call(
        app,
        `${CASES_URL}?q=${encodeURIComponent("支付核心")}&feedbackVerdict=valid`,
        { cookie: aliceCookie },
      );
      expect(searchRes.status).toBe(200);
      expect((searchRes.body as { cases: Array<{ id: string }> }).cases.map((c) => c.id)).toContain(
        firstBody.caseId,
      );

      // 吊销后新明文亦立即 401，历史案卷完整保留且零原密钥残存
      expect(
        (await call(app, `${TOKENS_URL}/${token.id}`, { method: "DELETE", cookie: chiefCookie }))
          .status,
      ).toBe(200);
      expect(
        (
          await call(app, COMPAT_EVENT_URL, {
            method: "POST",
            headers: { authorization: `Bearer ${newSecret}` },
            body: { externalId: "after-revoke", kind: "kuma.service.recovered", title: "已吊销" },
          })
        ).status,
      ).toBe(401);

      const dump = JSON.stringify(
        (await call(app, `${CASES_URL}/${firstBody.caseId}`, { cookie: aliceCookie })).body,
      );
      expect(dump).not.toContain(leakedGhToken);
      expect(dump).toContain("[REDACTED:github-token]");
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
