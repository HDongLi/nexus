import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, createTestDatabase } from "./testing/kit.ts";
import { projectRoots, seedProject } from "./testing/projects.ts";
import {
  clearWave3Tables,
  mountWave3Face,
  seedWave3Actors,
  withThreeWave3Faces,
} from "./testing/wave3-stage.ts";

/**
 * 企业纯粹客观语义本体（Is）组合根集成测试（2026-12-12 T-0137，设计 §1.2 & §2.2）：
 * 核验 all/dev 挂载启动、prod 整组 404 且零定时器、跨模块 EventLog 自动物化实体与 O2O 关系边
 * （含 MCP mutability/targetObjectTypes 与组织拓扑 responseSlaSeconds）、两级管理员可见裁剪与平滑退役。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

beforeEach(async () => {
  await clearWave3Tables(database);
});

afterAll(async () => {
  await roots?.removeAll();
  await database?.close();
});

describe("部署面隔离：prod 面屏蔽全部 /api/v1/ontology/* 且零后台定时器", () => {
  it("all 与 dev 面正常响应本体接口，prod 面三条路由均回 404 not_found 且零挂起定时器", async () => {
    const root = await roots.fresh();
    await withThreeWave3Faces(
      database.db,
      root,
      "onto-iso-admin",
      async ({ allM, devM, prodM, cookie }) => {
        expect(prodM.timers.pendingCount()).toBe(0);

        for (const m of [allM, devM]) {
          const sum = await call(m.composed.app, "/api/v1/ontology/summary", { cookie });
          expect(sum.status).toBe(200);
          const list = await call(m.composed.app, "/api/v1/ontology/objects", { cookie });
          expect(list.status).toBe(200);
        }

        const probes = [
          "/api/v1/ontology/summary",
          "/api/v1/ontology/objects",
          "/api/v1/ontology/objects/project/00000000-0000-4000-8000-000000000001",
        ];
        for (const path of probes) {
          const res = await call(prodM.composed.app, path, { cookie });
          expect(res.status, `prod GET ${path}`).toBe(404);
          expect(res.error?.code).toBe("not_found");
        }
      },
    );
  });
});

describe("跨模块 EventLog 实时物化客观本体、O2O 关系图、两级可见域与平滑退役", () => {
  it("自动物化工程/MCP/Skill/智能体岗位及其客观属性与 exposes_tool/governed_by 边，按两级管理员精准裁剪", async () => {
    const root = await roots.fresh();
    const { composed } = await mountWave3Face(database.db, "all", root);
    const { app, ontology } = composed;
    try {
      const { chief, chiefCookie, aliceCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        { prefix: "onto", slug: "onto-alpha", grantEveViewer: true },
      );
      const hiddenProj = await seedProject(
        database.db,
        { slug: "onto-secret", createdById: chief.id },
        root,
      );

      // 1. 登记带客观 mutability 与 targetObjectTypes 的全局 MCP 服务，并绑定至 proj
      const gSrvRes = await call(app, "/api/v1/mcp-gateway/catalog/servers", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          slug: "erp-ledger",
          title: "财务账本 MCP",
          transport: "http",
          url: "https://erp.example.test/mcp",
          mutability: "critical_write",
          targetObjectTypes: ["external", "project"],
        },
      });
      expect(gSrvRes.status).toBe(201);
      const gSrvId = (gSrvRes.body as { server: { id: string } }).server.id;

      const bindRes = await call(app, `/api/v1/mcp-gateway/projects/${proj.id}/bindings`, {
        method: "PUT",
        cookie: aliceCookie,
        body: { globalSkillIds: [], globalServerIds: [gSrvId] },
      });
      expect(bindRes.status).toBe(200);

      // 2. 创建带客观 responseSlaSeconds 的职能岗位，并建立 supervises 边与宿主工程绑定
      const nodeRes = await call(app, "/api/v1/agent-topology/nodes", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          name: "研发域督导岗位",
          functionalRole: "domain_lead",
          domainCategory: "产品与研发",
          hostProjectId: proj.id,
          responseSlaSeconds: 420,
        },
      });
      expect(nodeRes.status).toBe(201);
      const leadNodeId = (nodeRes.body as { node: { nodeId: string } }).node.nodeId;

      const edgeRes = await call(app, "/api/v1/agent-topology/edges", {
        method: "POST",
        cookie: chiefCookie,
        body: { fromNodeId: leadNodeId, toNodeId: `project:${proj.id}`, edgeKind: "supervises" },
      });
      expect(edgeRes.status).toBe(201);

      // 3. 更新岗位 SLA，验证属性更新与快照留痕
      const patchRes = await call(app, `/api/v1/agent-topology/nodes/${leadNodeId}`, {
        method: "PATCH",
        cookie: chiefCookie,
        body: { responseSlaSeconds: 240 },
      });
      expect(patchRes.status).toBe(200);

      await ontology.service.syncNow();

      // 4. 核验 MCP 服务实体属性与 proj -> exposes_tool -> mcp_server 边
      const mcpDetail = await call(app, `/api/v1/ontology/objects/mcp_server/${gSrvId}`, {
        cookie: chiefCookie,
      });
      expect(mcpDetail.status).toBe(200);
      expect(mcpDetail.body).toMatchObject({
        object: {
          uri: `nx://mcp_server/${gSrvId}`,
          objectType: "mcp_server",
          lifecycleState: "active",
          attributes: {
            slug: "erp-ledger",
            mutability: "critical_write",
            targetObjectTypes: ["external", "project"],
          },
        },
      });

      const projDetail = await call(app, `/api/v1/ontology/objects/project/${proj.id}`, {
        cookie: chiefCookie,
      });
      expect(projDetail.status).toBe(200);
      const outEdges = (
        projDetail.body as {
          outgoingEdges: Array<{ relation: string; toUri: string; lifecycleState: string }>;
        }
      ).outgoingEdges;
      expect(outEdges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            relation: "exposes_tool",
            toUri: `nx://mcp_server/${gSrvId}`,
            lifecycleState: "active",
          }),
          expect.objectContaining({
            relation: "governed_by",
            toUri: `nx://agent_role/${leadNodeId}`,
            lifecycleState: "active",
          }),
        ]),
      );

      // 5. 核验职能岗位实体最新 responseSlaSeconds 与快照留痕
      const roleDetail = await call(app, `/api/v1/ontology/objects/agent_role/${leadNodeId}`, {
        cookie: chiefCookie,
      });
      expect(roleDetail.status).toBe(200);
      expect(roleDetail.body).toMatchObject({
        object: {
          uri: `nx://agent_role/${leadNodeId}`,
          lifecycleState: "active",
          attributes: {
            functionalRole: "domain_lead",
            responseSlaSeconds: 240,
          },
        },
      });
      expect((roleDetail.body as { snapshots: unknown[] }).snapshots.length).toBeGreaterThanOrEqual(
        2,
      );

      // 6. 两级管理员可见范围裁剪：alice 可见 proj 及一跳相连的全局 MCP，但看不到无关 hiddenProj；eve 无可读编辑权得空摘要与 404
      expect(
        (await call(app, `/api/v1/ontology/objects/mcp_server/${gSrvId}`, { cookie: aliceCookie }))
          .status,
      ).toBe(200);
      const aliceHidden = await call(app, `/api/v1/ontology/objects/project/${hiddenProj.id}`, {
        cookie: aliceCookie,
      });
      expect(aliceHidden.status).toBe(404);
      expect(aliceHidden.error?.code).toBe("ontology_object_not_found");

      const eveSummary = await call(app, "/api/v1/ontology/summary", { cookie: eveCookie });
      expect(eveSummary.status).toBe(200);
      expect(eveSummary.body).toMatchObject({ totalObjects: 0, totalActiveEdges: 0 });
      expect(
        (await call(app, `/api/v1/ontology/objects/project/${proj.id}`, { cookie: eveCookie }))
          .status,
      ).toBe(404);

      // 7. 删除全局 MCP 与职能岗位 → 本体实体与关系边平滑置为 retired（零物理删除历史快照）
      expect(
        (
          await call(app, `/api/v1/mcp-gateway/catalog/servers/${gSrvId}`, {
            method: "DELETE",
            cookie: chiefCookie,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await call(app, `/api/v1/agent-topology/nodes/${leadNodeId}`, {
            method: "DELETE",
            cookie: chiefCookie,
          })
        ).status,
      ).toBe(200);

      await ontology.service.syncNow();
      const retiredRole = await call(app, `/api/v1/ontology/objects/agent_role/${leadNodeId}`, {
        cookie: chiefCookie,
      });
      expect(retiredRole.status).toBe(200);
      expect(retiredRole.body).toMatchObject({
        object: { lifecycleState: "retired" },
      });
      const retiredMcp = await call(app, `/api/v1/ontology/objects/mcp_server/${gSrvId}`, {
        cookie: chiefCookie,
      });
      expect(retiredMcp.body).toMatchObject({
        object: { lifecycleState: "retired" },
      });
    } finally {
      await shutdownApp(composed, { close: async () => undefined });
    }
  }, 45_000);
});
