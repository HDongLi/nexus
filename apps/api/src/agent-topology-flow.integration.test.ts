import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, clock, createTestDatabase } from "./testing/kit.ts";
import { projectRoots, seedProject } from "./testing/projects.ts";
import {
  clearWave3Tables,
  mountWave3Face,
  seedWave3Actors,
  withThreeWave3Faces,
} from "./testing/wave3-stage.ts";

/**
 * 全系统职能 Agent 组织拓扑部署面隔离、节点安检、排他锁 DAG 防环/4 层限深与两级管理员血缘集成测试
 * （2026-12-11 T-0129，设计 §2–§4）。派单与 Stalker/Literature 联动见 agent-topology-dispatch.integration.test.ts。
 */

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
  await database.db.execute(sql`delete from agent_topology_edges`);
  await database.db.execute(sql`delete from agent_topology_nodes`);
  await database.db.execute(sql`delete from portal_app_entries`);
  await clearWave3Tables(database);
});

describe("部署面边界与零常驻进程守卫（NEXUS_FACE_MODE=prod 全 9 条路由回 404）", () => {
  it("all 与 dev 面正常提供组织拓扑服务；prod 面全部 9 条路由回 404 且 0 后台定时器", async () => {
    const root = await roots.fresh();
    await withThreeWave3Faces(
      database.db,
      root,
      "topo-iso-chief",
      async ({ allM, devM, prodM, cookie }) => {
        expect(prodM.timers.pendingCount()).toBe(0);
        expect((await call(allM.composed.app, "/api/v1/agent-topology", { cookie })).status).toBe(
          200,
        );
        expect((await call(devM.composed.app, "/api/v1/agent-topology", { cookie })).status).toBe(
          200,
        );

        const id = randomUUID();
        for (const probe of [
          { method: "GET", path: "/api/v1/agent-topology" },
          {
            method: "POST",
            path: "/api/v1/agent-topology/dispatch",
            body: {
              fromNodeId: `func:${id}`,
              toNodeId: `project:${id}`,
              speechAct: "directive",
              goalSummary: "probe",
            },
          },
          {
            method: "POST",
            path: "/api/v1/agent-topology/edges",
            body: { fromNodeId: `func:${id}`, toNodeId: `project:${id}`, edgeKind: "supervises" },
          },
          { method: "DELETE", path: `/api/v1/agent-topology/edges/${id}` },
          { method: "GET", path: `/api/v1/agent-topology/projects/${id}/lineage` },
          {
            method: "POST",
            path: "/api/v1/agent-topology/nodes",
            body: { name: "总控", functionalRole: "executive" },
          },
          { method: "GET", path: `/api/v1/agent-topology/nodes/func:${id}/lineage` },
          {
            method: "PATCH",
            path: `/api/v1/agent-topology/nodes/func:${id}`,
            body: { enabled: false },
          },
          { method: "DELETE", path: `/api/v1/agent-topology/nodes/func:${id}` },
        ]) {
          const res = await call(prodM.composed.app, probe.path, {
            method: probe.method,
            cookie,
            ...(probe.body === undefined ? {} : { body: probe.body }),
          });
          expect(res.status, `prod ${probe.method} ${probe.path}`).toBe(404);
          expect(res.error?.code).toBe("not_found");
        }
      },
    );
  });
});

describe("职能节点安检与幂等、排他锁 DAG 防环与 4 层限深、两级管理员血缘与热停用", () => {
  it("跑通自动物化工程叶子、成环/超深 409、两级管理员血缘隔离（防存在性泄露）及级联删边", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-11T09:00:00.000Z"));
    const mounted = await mountWave3Face(database.db, "all", root, { time: clk });
    const { app } = mounted.composed;

    try {
      const { chief, chiefCookie, aliceCookie, bobCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        {
          prefix: "topo",
          slug: "cert-hub",
          grantEveViewer: true,
        },
      );
      const otherProj = await seedProject(
        database.db,
        { slug: "erp-ledger", createdById: chief.id },
        root,
      );

      expect(
        (
          await call(app, `/api/v1/portal/admin/apps/${proj.id}`, {
            method: "PUT",
            cookie: chiefCookie,
            body: {
              entryMode: "subpath",
              subpath: "",
              externalUrl: "",
              icon: "layers",
              description: "证书签章中心",
              category: "产品与研发",
              published: true,
              sortOrder: 0,
            },
          })
        ).status,
      ).toBe(200);

      for (const method of ["PATCH", "DELETE"] as const) {
        const immut = await call(app, `/api/v1/agent-topology/nodes/project:${proj.id}`, {
          method,
          cookie: chiefCookie,
          ...(method === "PATCH" ? { body: { enabled: false } } : {}),
        });
        expect(immut.status).toBe(400);
        expect(immut.error?.code).toBe("topology_project_node_immutable");
      }

      const blockedNode = await call(app, "/api/v1/agent-topology/nodes", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          name: "拦截测试节点",
          functionalRole: "executive",
          charterPrompt: "含阻断载荷 STRICT_BLOCK_PAYLOAD",
        },
      });
      expect(blockedNode.status).toBe(422);
      expect(blockedNode.error?.code).toBe("topology_text_blocked");

      const createNode = async (body: Record<string, unknown>) => {
        const res = await call(app, "/api/v1/agent-topology/nodes", {
          method: "POST",
          cookie: chiefCookie,
          body,
        });
        expect(res.status).toBe(201);
        return (res.body as { node: { nodeId: string } }).node.nodeId;
      };

      const execId = await createNode({
        name: "全局总控",
        functionalRole: "executive",
        charterPrompt: "所有变更必须附可验证回归测试并遵守零凭据铁律。",
        inheritedSkills: ["contract-first", "audit-trail"],
      });

      const dupName = await call(app, "/api/v1/agent-topology/nodes", {
        method: "POST",
        cookie: chiefCookie,
        body: { name: "全局总控", functionalRole: "triage" },
      });
      expect(dupName.status).toBe(409);
      expect(dupName.error?.code).toBe("topology_node_name_taken");

      const leadId = await createNode({
        name: "研发域主管",
        functionalRole: "domain_lead",
        domainCategory: "产品与研发",
        charterPrompt: "研发域工程单文件严控 400 行。",
        inheritedSkills: ["audit-trail", "deep-module"],
      });
      const secId = await createNode({
        name: "安全合规审查",
        functionalRole: "security_reviewer",
        hostProjectId: otherProj.id,
        charterPrompt: "安全审查节点须核验输入边界。",
        inheritedSkills: ["owasp-review"],
      });
      const triageId = await createNode({ name: "跨工程分诊台", functionalRole: "triage" });
      const opsId = await createNode({ name: "可用性巡检", functionalRole: "ops_inspector" });

      // 原值重发 PATCH 零写零事件幂等
      const beforeNoop = (
        await database.db.execute(
          sql`select 1 from events where type = 'agent-topology.node.updated'`,
        )
      ).rows.length;
      expect(
        (
          await call(app, `/api/v1/agent-topology/nodes/${triageId}`, {
            method: "PATCH",
            cookie: chiefCookie,
            body: { name: "跨工程分诊台" },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await database.db.execute(
            sql`select 1 from events where type = 'agent-topology.node.updated'`,
          )
        ).rows.length,
      ).toBe(beforeNoop);

      // 叶子禁管辖、双工程禁私连、显式/并发防环 409 与 4 层节点上限（第 5 层 409）
      expect(
        (
          await call(app, "/api/v1/agent-topology/edges", {
            method: "POST",
            cookie: chiefCookie,
            body: { fromNodeId: `project:${proj.id}`, toNodeId: leadId, edgeKind: "supervises" },
          })
        ).error?.code,
      ).toBe("topology_project_cannot_supervise");
      expect(
        (
          await call(app, "/api/v1/agent-topology/edges", {
            method: "POST",
            cookie: chiefCookie,
            body: {
              fromNodeId: `project:${proj.id}`,
              toNodeId: `project:${otherProj.id}`,
              edgeKind: "collaborates",
            },
          })
        ).error?.code,
      ).toBe("topology_invalid_collaboration_endpoints");

      for (const [fromNodeId, toNodeId, edgeKind] of [
        [execId, leadId, "supervises"],
        [leadId, secId, "supervises"],
        [leadId, `project:${proj.id}`, "supervises"],
        [triageId, `project:${proj.id}`, "collaborates"],
      ] as const) {
        expect(
          (
            await call(app, "/api/v1/agent-topology/edges", {
              method: "POST",
              cookie: chiefCookie,
              body: { fromNodeId, toNodeId, edgeKind },
            })
          ).status,
        ).toBe(201);
      }

      const cycleRes = await call(app, "/api/v1/agent-topology/edges", {
        method: "POST",
        cookie: chiefCookie,
        body: { fromNodeId: secId, toNodeId: execId, edgeKind: "supervises" },
      });
      expect(cycleRes.status).toBe(409);
      expect(cycleRes.error?.code).toBe("topology_cycle_detected");
      expect(cycleRes.error?.details?.cyclePath).toEqual([secId, execId, leadId, secId]);

      const [raceA, raceB] = await Promise.all([
        call(app, "/api/v1/agent-topology/edges", {
          method: "POST",
          cookie: chiefCookie,
          body: { fromNodeId: triageId, toNodeId: opsId, edgeKind: "supervises" },
        }),
        call(app, "/api/v1/agent-topology/edges", {
          method: "POST",
          cookie: chiefCookie,
          body: { fromNodeId: opsId, toNodeId: triageId, edgeKind: "supervises" },
        }),
      ]);
      expect([raceA.status, raceB.status].sort()).toEqual([201, 409]);

      // 清理并发胜出的那条边后再搭 4 层链验证第 5 层拦截
      const winningRaceId = (
        (raceA.status === 201 ? raceA.body : raceB.body) as { edge: { id: string } }
      ).edge.id;
      expect(
        (
          await call(app, `/api/v1/agent-topology/edges/${winningRaceId}`, {
            method: "DELETE",
            cookie: chiefCookie,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await call(app, "/api/v1/agent-topology/edges", {
            method: "POST",
            cookie: chiefCookie,
            body: { fromNodeId: secId, toNodeId: opsId, edgeKind: "supervises" },
          })
        ).status,
      ).toBe(201);

      const l5Res = await call(app, "/api/v1/agent-topology/edges", {
        method: "POST",
        cookie: chiefCookie,
        body: { fromNodeId: opsId, toNodeId: `project:${otherProj.id}`, edgeKind: "supervises" },
      });
      expect(l5Res.status).toBe(409);
      expect(l5Res.error?.code).toBe("topology_max_depth_exceeded");

      // 两级管理员血缘隔离与热停用阻断
      expect((await call(app, "/api/v1/agent-topology", { cookie: aliceCookie })).status).toBe(403);
      expect(
        (await call(app, `/api/v1/agent-topology/nodes/${execId}/lineage`, { cookie: aliceCookie }))
          .status,
      ).toBe(403);
      expect(
        (
          await call(app, `/api/v1/agent-topology/projects/${otherProj.id}/lineage`, {
            cookie: aliceCookie,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(app, `/api/v1/agent-topology/projects/${proj.id}/lineage`, {
            cookie: bobCookie,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(app, `/api/v1/agent-topology/projects/${proj.id}/lineage`, {
            cookie: eveCookie,
          })
        ).status,
      ).toBe(404);

      const aliceLineage = await call(app, `/api/v1/agent-topology/projects/${proj.id}/lineage`, {
        cookie: aliceCookie,
      });
      expect(aliceLineage.status).toBe(200);
      expect(aliceLineage.body).toMatchObject({
        lineage: {
          nodeId: `project:${proj.id}`,
          domainCategory: "产品与研发",
          level: 3,
          effectiveSkills: ["contract-first", "audit-trail", "deep-module"],
        },
      });

      await call(app, `/api/v1/agent-topology/nodes/${leadId}`, {
        method: "PATCH",
        cookie: chiefCookie,
        body: { enabled: false },
      });
      const paused = await call(app, `/api/v1/agent-topology/nodes/project:${proj.id}/lineage`, {
        cookie: aliceCookie,
      });
      expect(
        (paused.body as { lineage: { effectiveSkills: string[] } }).lineage.effectiveSkills,
      ).toEqual([]);

      const delTriage = await call(app, `/api/v1/agent-topology/nodes/${triageId}`, {
        method: "DELETE",
        cookie: chiefCookie,
      });
      expect(delTriage.status).toBe(200);
      expect((delTriage.body as { removedEdgeCount: number }).removedEdgeCount).toBe(1);
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
