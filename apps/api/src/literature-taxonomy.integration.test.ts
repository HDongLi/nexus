import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, clock, createTestDatabase } from "./testing/kit.ts";
import { seedProject, projectRoots } from "./testing/projects.ts";
import { clearWave3Tables, mountWave3Face, seedWave3Actors } from "./testing/wave3-stage.ts";

/**
 * 文献馆三层同心圆事项分类体系集成测试（2026-12-11 T-0125，设计 §2–§4）：
 * 全链路核验门户业务域事务外只读继承、OCEL 2.0 七类多锚点挂接与跨卷反查、
 * 五大变更意图题材单调升格、两级管理员校准锁死防覆盖与 GET /api/v1/literature/facets 实时分面隔离。
 */

const TOKENS_URL = "/api/v1/literature/tokens";
const INGEST_URL = "/api/v1/literature/ingest";
const CASES_URL = "/api/v1/literature/cases";
const FACETS_URL = "/api/v1/literature/facets";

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

describe("文献馆三层同心圆事项分类、OCEL 多锚点跨卷反查、两级管理员校准与实时分面计数", () => {
  it("打通门户业务域继承、R223 多锚点安检、题材单调升格、两级管理员校准防覆盖与分面隔离", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-11T09:00:00.000Z"));
    const mounted = await mountWave3Face(database.db, "all", root, { time: clk });
    const { app, eventLog } = mounted.composed;

    try {
      const { chief, chiefCookie, aliceCookie, bobCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        { prefix: "tax", slug: "sales-hub" },
      );
      const rdProj = await seedProject(
        database.db,
        { slug: "rd-kernel", createdById: chief.id },
        root,
      );

      // 1) 为 sales-hub 配置门户业务域 category = "销售与合同"
      const portalPut = await call(app, `/api/v1/portal/admin/apps/${proj.id}`, {
        method: "PUT",
        cookie: aliceCookie,
        body: {
          entryMode: "subpath",
          subpath: "",
          externalUrl: "",
          icon: "briefcase",
          description: "销售与合同履约平台",
          category: "销售与合同",
          published: true,
          sortOrder: 10,
        },
      });
      expect(portalPut.status).toBe(200);

      // 2) EventLog 消费器事务外继承门户业务域（含 source="projects" 的 UUID subject 兜底 -> creation）
      await eventLog.emit({
        type: "projects.project.created",
        source: "projects",
        subject: proj.id,
        payload: { slug: "sales-hub", name: "销售与合同中台" },
        occurredAt: clk.now().toISOString(),
      });

      // 3) 意见开卷（无门户分组的 rd-kernel 回退 "产品与研发" + "remediation"，后续沙盒合入不降级）
      const feedbackItemId = randomUUID();
      const sandboxId = randomUUID();
      await eventLog.emit({
        type: "feedback.item.created",
        source: "feedback",
        subject: feedbackItemId,
        payload: {
          itemId: feedbackItemId,
          projectId: rdProj.id,
          type: "bug",
          title: "订单导出表头错位",
        },
        occurredAt: clk.now().toISOString(),
      });
      clk.tick(1_000);
      await eventLog.emit({
        type: "sessions.sandbox.merged",
        source: "sessions",
        subject: sandboxId,
        payload: {
          correlationKey: `feedback:${feedbackItemId}`,
          projectId: rdProj.id,
          sandboxId,
          branch: "sb/fix-export-header",
        },
        occurredAt: clk.now().toISOString(),
      });

      // 4) 签发 R223 令牌：验证 objects 高危凭据 422 拦截+退配额，以及多锚点跨卷入库与题材自动升格
      const tokRes = await call(app, TOKENS_URL, {
        method: "POST",
        cookie: chiefCookie,
        body: { source: "contract-bridge", name: "合同网关探针", dailyLimit: 5 },
      });
      expect(tokRes.status).toBe(201);
      const { secret } = tokRes.body as { secret: string };

      const blockedObjRes = await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: {
          externalId: "ctr-blocked-1",
          kind: "contract.sync",
          title: "高危对象标签拦截校验",
          objects: [{ objectType: "external", objectId: "CTR-BLK", label: "STRICT_BLOCK_PAYLOAD" }],
        },
      });
      expect(blockedObjRes.status).toBe(422);
      expect(blockedObjRes.error?.code).toBe("literature_text_blocked");
      const tokList = (
        await call(app, `${TOKENS_URL}?source=contract-bridge`, { cookie: chiefCookie })
      ).body as { tokens: Array<{ usedToday: number }> };
      expect(tokList.tokens[0]?.usedToday).toBe(0);

      const releaseId = randomUUID();
      const leakedGh = `ghp_${"B2c3D4e5F6g7H8i9J0k1L2m3N4o5"}`;
      clk.tick(1_000);
      const ctrCaseA = await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: {
          externalId: "ctr-sync-1",
          kind: "contract.clause.synced",
          correlationKey: "ctr:sync:2026-089",
          projectSlug: "sales-hub",
          hostNode: "edge-node-01",
          title: "年度销售主合同条款同步",
          attributes: { releaseId, commit: "9f8e7d6c5b4a" },
          objects: [
            { objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" },
            { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" },
            { objectType: "external", objectId: "CTR-DIAG", label: `追踪票 ${leakedGh}` },
          ],
        },
      });
      expect(ctrCaseA.status).toBe(201);
      const caseAId = (ctrCaseA.body as { caseId: string }).caseId;

      // 常规演进途中发生 deploy.release.failed → 自动单调升格为 incident
      clk.tick(1_000);
      await eventLog.emit({
        type: "deploy.release.failed",
        source: "deploy",
        subject: releaseId,
        payload: {
          caseKey: "ctr:sync:2026-089",
          projectId: proj.id,
          releaseId,
          commit: "9f8e7d6c5b4a",
          hostNode: "edge-node-01",
        },
        occurredAt: clk.now().toISOString(),
      });

      // 第二宗案卷共享同一外部锚点 CTR-2026-089，供跨卷反查验证
      clk.tick(1_000);
      const ctrCaseB = await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: {
          externalId: "ctr-invoice-1",
          kind: "contract.invoice.checked",
          correlationKey: "ctr:invoice:2026-089",
          projectSlug: "sales-hub",
          title: "合同回款发票核对",
          objects: [{ objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" }],
        },
      });
      expect(ctrCaseB.status).toBe(201);
      const caseBId = (ctrCaseB.body as { caseId: string }).caseId;

      // 核验 Case A 自动继承 "销售与合同"、自动升格 "incident"、多锚点脱敏且零原凭据泄漏
      const detailA = await call(app, `${CASES_URL}/${caseAId}`, { cookie: bobCookie });
      expect(detailA.status).toBe(200);
      const summaryA = (
        detailA.body as {
          case: {
            businessDomain: string;
            intentGenre: string;
            taxonomyOverridden: boolean;
            objects: Array<{ objectType: string; objectId: string; label: string }>;
          };
        }
      ).case;
      expect(summaryA.businessDomain).toBe("销售与合同");
      expect(summaryA.intentGenre).toBe("incident");
      expect(summaryA.taxonomyOverridden).toBe(false);
      expect(summaryA.objects.map((o) => `${o.objectType}:${o.objectId}:${o.label}`)).toEqual(
        expect.arrayContaining([
          `project:${proj.id}:sales-hub`,
          "host:edge-node-01:边缘网关节点",
          `release:${releaseId}:9f8e7d6`,
          "external:CTR-2026-089:年度销售主合同",
          "external:CTR-DIAG:追踪票 [REDACTED:github-token]",
        ]),
      );
      expect(JSON.stringify(detailA.body)).not.toContain(leakedGh);

      // 核验 rd-kernel 意见案卷保持 "产品与研发" + "remediation" 不降级
      const rdCases = (
        (await call(app, `${CASES_URL}?projectId=${rdProj.id}`, { cookie: chiefCookie })).body as {
          cases: Array<{ businessDomain: string; intentGenre: string }>;
        }
      ).cases;
      expect(rdCases[0]).toMatchObject({
        businessDomain: "产品与研发",
        intentGenre: "remediation",
      });

      // 5) 按 OCEL 锚点 objectType=external&objectId=CTR-2026-089 跨案卷反查精确命中 Case A 与 Case B
      const byObject = await call(
        app,
        `${CASES_URL}?objectType=external&objectId=${encodeURIComponent("CTR-2026-089")}`,
        { cookie: bobCookie },
      );
      expect(byObject.status).toBe(200);
      expect(
        (byObject.body as { cases: Array<{ id: string }> }).cases.map((c) => c.id).sort(),
      ).toEqual([caseAId, caseBId].sort());

      // 6) 两级管理员原位分类校准权限门禁、幂等与锁死防覆盖
      for (const [ck, payload, expectedStatus] of [
        [aliceCookie, {}, 400],
        [eveCookie, { intentGenre: "governance" }, 404],
        [bobCookie, { intentGenre: "governance" }, 403],
        [aliceCookie, { businessDomain: "超长".repeat(17) }, 400],
        [aliceCookie, { businessDomain: "STRICT_BLOCK_PAYLOAD" }, 422],
      ] as const) {
        const res = await call(app, `${CASES_URL}/${caseAId}/taxonomy`, {
          method: "PATCH",
          cookie: ck,
          body: payload,
        });
        expect(res.status).toBe(expectedStatus);
      }

      clk.tick(1_000);
      const alicePatch = await call(app, `${CASES_URL}/${caseAId}/taxonomy`, {
        method: "PATCH",
        cookie: aliceCookie,
        body: { businessDomain: "  法务与合规  ", intentGenre: "governance" },
      });
      expect(alicePatch.status).toBe(200);
      expect((alicePatch.body as { case: Record<string, unknown> }).case).toMatchObject({
        businessDomain: "法务与合规",
        intentGenre: "governance",
        taxonomyOverridden: true,
      });

      // 原值重复校准幂等：零新增审计事件
      const dupPatch = await call(app, `${CASES_URL}/${caseAId}/taxonomy`, {
        method: "PATCH",
        cookie: aliceCookie,
        body: { businessDomain: "法务与合规", intentGenre: "governance" },
      });
      expect(dupPatch.status).toBe(200);
      expect(
        (
          await database.db.execute(
            sql`select 1 from events where type = 'literature.case.taxonomy-updated'`,
          )
        ).rows,
      ).toHaveLength(1);

      // 再次向同关联键推入 critical 掉线告警，校准结果锁死不被覆盖
      clk.tick(1_000);
      await call(app, INGEST_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: {
          externalId: "ctr-after-lock",
          kind: "kuma.service.down",
          severity: "critical",
          correlationKey: "ctr:sync:2026-089",
          projectSlug: "sales-hub",
          title: "锁死后再次掉线",
        },
      });

      const whyA = await call(app, `${CASES_URL}/${caseAId}/why`, { cookie: aliceCookie });
      expect(whyA.status).toBe(200);
      const whyBody = whyA.body as {
        businessDomain: string;
        intentGenre: string;
        taxonomyOverridden: boolean;
        objects: unknown[];
        layers: { decision: Array<{ eventType: string; title: string }> };
      };
      expect(whyBody.businessDomain).toBe("法务与合规");
      expect(whyBody.intentGenre).toBe("governance");
      expect(whyBody.taxonomyOverridden).toBe(true);
      expect(whyBody.objects.length).toBeGreaterThanOrEqual(5);
      expect(
        whyBody.layers.decision.some(
          (e) =>
            e.eventType === "literature.case.taxonomy-updated" &&
            e.title === "人工分类校准：法务与合规 · 治理",
        ),
      ).toBe(true);

      // 7) 实时分面聚合计数与两级可见范围隔离
      const aliceFacets = await call(app, FACETS_URL, { cookie: aliceCookie });
      expect(aliceFacets.status).toBe(200);
      const fBody = aliceFacets.body as {
        totalCases: number;
        byBusinessDomain: Array<{ businessDomain: string; count: number }>;
        byIntentGenre: Record<string, number>;
        byObjectType: Record<string, number>;
      };
      expect(fBody.byBusinessDomain.slice(0, 5).map((d) => d.businessDomain)).toEqual([
        "产品与研发",
        "销售与合同",
        "生产与质量",
        "财务与人力",
        "运营与通用",
      ]);
      expect(fBody.byBusinessDomain.find((d) => d.businessDomain === "法务与合规")?.count).toBe(1);
      expect(
        fBody.byBusinessDomain.find((d) => d.businessDomain === "销售与合同")?.count,
      ).toBeGreaterThanOrEqual(2);
      expect(fBody.byIntentGenre.governance).toBeGreaterThanOrEqual(1);
      expect(fBody.byObjectType.external).toBe(2);

      // 无权用户 eve 查询全量分面得 0，指定无权 projectId 回 404
      const eveFacets = await call(app, FACETS_URL, { cookie: eveCookie });
      expect(eveFacets.status).toBe(200);
      expect((eveFacets.body as { totalCases: number }).totalCases).toBe(0);
      expect(
        (await call(app, `${FACETS_URL}?projectId=${proj.id}`, { cookie: eveCookie })).status,
      ).toBe(404);
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
