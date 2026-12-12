import type { DatabaseHandle } from "@nexus/db";
import type {
  LiteratureCaseSummary,
  LiteratureCaseWhyView,
  LiteratureFacetsView,
} from "@nexus/literature";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, clock, createTestDatabase } from "./testing/kit.ts";
import { projectRoots, seedProject } from "./testing/projects.ts";
import { clearWave3Tables, mountWave3Face, seedWave3Actors } from "./testing/wave3-stage.ts";

/**
 * 文献馆三层分类、首帧初始意图双轨 5×5 相变矩阵、跨工程多业务域数组与 nx:// 本体 URI 穿透集成测试
 * （2026-12-11 T-0125，2026-12-12 T-0136，设计 §4.1–§4.3）。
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

describe("文献馆相变双轨、5×5 实证相变矩阵、多业务域数组与十类 nx:// 本体穿透", () => {
  it("打通 originIntent 首帧锁定、相变 L2 审计防重、跨工程多业务域检索分面与 nx:// URI 精确穿透", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-12T09:00:00.000Z"));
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

      // 2) EventLog 消费器事务外继承门户业务域（source="projects" UUID subject -> creation）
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
      const mcpServerId = randomUUID();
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
            { objectType: "mcp_server", objectId: mcpServerId, label: "contract-ledger-mcp" },
            { objectType: "external", objectId: "CTR-DIAG", label: `追踪票 ${leakedGh}` },
          ],
        },
      });
      expect(ctrCaseA.status).toBe(201);
      const caseAId = (ctrCaseA.body as { caseId: string }).caseId;

      // 常规演进途中发生 deploy.release.failed → 自动单调升格为 incident（originIntent 永锁 evolution）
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

      // 第二宗案卷共享同一外部锚点 CTR-2026-089，并由跨工程 rd-kernel（产品与研发）与拓扑岗位协同参与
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

      clk.tick(1_000);
      await eventLog.emit({
        type: "agent-topology.task.dispatched",
        source: "agent-topology",
        payload: {
          caseKey: "ctr:invoice:2026-089",
          projectId: rdProj.id,
          fromNodeId: "func:finance-auditor",
          toNodeId: `project:${rdProj.id}`,
          title: "跨工程派发发票核验子项",
          summary: "财务审计岗协同研发内核核验",
        },
        occurredAt: clk.now().toISOString(),
      });

      const detailA = await call(app, `${CASES_URL}/${caseAId}`, { cookie: bobCookie });
      expect(detailA.status).toBe(200);
      const summaryA = (detailA.body as { case: LiteratureCaseSummary }).case;
      expect(summaryA).toMatchObject({
        businessDomain: "销售与合同",
        businessDomains: ["销售与合同"],
        originIntent: "evolution",
        intentGenre: "incident",
        taxonomyOverridden: false,
      });
      expect(summaryA.objects.map((o) => o.objectUri)).toEqual(
        expect.arrayContaining([
          `nx://project/${proj.id}`,
          "nx://host/edge-node-01",
          `nx://release/${releaseId}`,
          `nx://mcp_server/${mcpServerId}`,
          "nx://external/CTR-2026-089",
          "nx://external/CTR-DIAG",
        ]),
      );
      expect(JSON.stringify(detailA.body)).not.toContain(leakedGh);

      const detailB = await call(app, `${CASES_URL}/${caseBId}`, { cookie: bobCookie });
      expect((detailB.body as { case: LiteratureCaseSummary }).case).toMatchObject({
        businessDomain: "销售与合同",
        businessDomains: ["销售与合同", "运营与通用"],
        originIntent: "evolution",
        intentGenre: "governance",
      });

      const aliceCross = await call(
        app,
        `${CASES_URL}?businessDomain=${encodeURIComponent("运营与通用")}`,
        { cookie: aliceCookie },
      );
      expect(
        (aliceCross.body as { cases: LiteratureCaseSummary[] }).cases.map((c) => c.id),
      ).toEqual([caseBId]);

      // 5) 按规范 objectUri 一步穿透检索（非法 URI 回 400）
      expect(
        (await call(app, `${CASES_URL}?objectUri=http://not-ontology`, { cookie: bobCookie }))
          .status,
      ).toBe(400);
      const byObjectUri = await call(
        app,
        `${CASES_URL}?objectUri=${encodeURIComponent("nx://external/CTR-2026-089")}`,
        { cookie: bobCookie },
      );
      expect(
        (byObjectUri.body as { cases: LiteratureCaseSummary[] }).cases.map((c) => c.id).sort(),
      ).toEqual([caseAId, caseBId].sort());

      // 6) 两级管理员原位分类校准权限门禁、originIntent 绝不被覆写、主域置首与防自动覆盖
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
      expect((alicePatch.body as { case: LiteratureCaseSummary }).case).toMatchObject({
        businessDomain: "法务与合规",
        businessDomains: ["法务与合规", "销售与合同"],
        originIntent: "evolution",
        intentGenre: "governance",
        taxonomyOverridden: true,
      });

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
      expect(
        (
          await database.db.execute(
            sql`select 1 from events where type = 'literature.case.phase-transitioned'`,
          )
        ).rows,
      ).toHaveLength(2);

      // 锁死后再次推入 critical 掉线告警，校准结果与 originIntent 均保持不变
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
      const whyBody = whyA.body as LiteratureCaseWhyView;
      expect(whyBody).toMatchObject({
        businessDomain: "法务与合规",
        businessDomains: ["法务与合规", "销售与合同"],
        originIntent: "evolution",
        intentGenre: "governance",
        taxonomyOverridden: true,
      });
      expect(whyBody.objects.some((o) => o.objectUri === `nx://mcp_server/${mcpServerId}`)).toBe(
        true,
      );
      expect(
        whyBody.layers.judgment.filter((e) => e.eventType === "literature.case.phase-transitioned"),
      ).toEqual([
        expect.objectContaining({
          title: "意图相变升格：演进 → 应急",
          severity: "warn",
        }),
      ]);
      expect(
        whyBody.layers.decision.some(
          (e) =>
            e.eventType === "literature.case.taxonomy-updated" &&
            e.title === "人工分类校准：法务与合规 · 治理",
        ),
      ).toBe(true);

      // 7) 实时分面聚合计数、10 类对象与 5×5 phaseMatrix 两级可见范围隔离
      const aliceFacets = await call(app, FACETS_URL, { cookie: aliceCookie });
      const fBody = aliceFacets.body as LiteratureFacetsView;
      expect(fBody.totalCases).toBeGreaterThanOrEqual(3);
      expect(fBody.phaseMatrix.counts5x5.flat().reduce((a, b) => a + b, 0)).toBe(fBody.totalCases);
      expect(fBody.byBusinessDomain.find((d) => d.businessDomain === "法务与合规")?.count).toBe(1);
      expect(
        fBody.byBusinessDomain.find((d) => d.businessDomain === "销售与合同")?.count,
      ).toBeGreaterThanOrEqual(3);
      expect(
        fBody.byBusinessDomain.find((d) => d.businessDomain === "运营与通用")?.count,
      ).toBeGreaterThanOrEqual(1);
      expect(fBody.byObjectType).toMatchObject({ external: 2, mcp_server: 1, agent_role: 1 });
      expect(fBody.phaseMatrix.escalatedCases).toBe(2);
      expect(fBody.phaseMatrix.counts5x5[1]?.[4]).toBe(2);
      expect(fBody.phaseMatrix.probabilities5x5[1]?.[4]).toBe(0.6667);

      const eveFacets = (await call(app, FACETS_URL, { cookie: eveCookie }))
        .body as LiteratureFacetsView;
      expect(eveFacets.totalCases).toBe(0);
      expect(eveFacets.phaseMatrix.escalatedCases).toBe(0);
      expect(
        (await call(app, `${FACETS_URL}?projectId=${proj.id}`, { cookie: eveCookie })).status,
      ).toBe(404);
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
