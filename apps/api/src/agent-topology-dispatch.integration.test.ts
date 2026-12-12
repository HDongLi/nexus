import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, clock, createTestDatabase } from "./testing/kit.ts";
import { projectRoots, seedProject } from "./testing/projects.ts";
import { clearWave3Tables, mountWave3Face, seedWave3Actors } from "./testing/wave3-stage.ts";

/**
 * 组织拓扑受 @nexus/stalker 8×8 言行矩阵与 hop<=3 管辖的确定性派单、Stalker 三项计数谓词、
 * Literature 同卷 L4_outcome 自动归并及工程删除零外键阻塞集成测试（2026-12-11 T-0129，设计 §2.1、§3.2）。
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
  await clearWave3Tables(database);
});

describe("受 @nexus/stalker 8×8 与 hop<=3 管辖的确定性派单、下游因果归并及工程删除零阻塞", () => {
  it("核验跳数/言行越权/停用/缺宿主工程守卫、幂等入队、Stalker 三项计数、Literature 同卷及删工程零阻塞", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-11T11:00:00.000Z"));
    const mounted = await mountWave3Face(database.db, "all", root, { time: clk });
    const { app, stalker, literature } = mounted.composed;

    try {
      const { chief, chiefCookie, bobCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        { prefix: "tdisp", slug: "sign-core", grantEveViewer: true },
      );
      const hostProj = await seedProject(
        database.db,
        { slug: "sec-sandbox", createdById: chief.id },
        root,
      );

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
        charterPrompt: "全站变更须通过契约与安全闸。",
        inheritedSkills: ["contract-gate"],
      });
      const leadId = await createNode({
        name: "研发域主管",
        functionalRole: "domain_lead",
        charterPrompt: "研发域任务须补齐回归单测。",
        inheritedSkills: ["regression-test"],
      });
      const secId = await createNode({
        name: "安全合规审查",
        functionalRole: "security_reviewer",
        hostProjectId: hostProj.id,
        inheritedSkills: ["credential-scan"],
      });
      const triageId = await createNode({ name: "跨工程分诊台", functionalRole: "triage" });

      for (const [fromNodeId, toNodeId, edgeKind] of [
        [execId, leadId, "supervises"],
        [leadId, `project:${proj.id}`, "supervises"],
        [triageId, secId, "collaborates"],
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

      // 1. hop > 3 硬熔断、无直接拓扑连线、言行方向越权与未绑宿主工程守卫
      expect(
        (
          await call(app, "/api/v1/agent-topology/dispatch", {
            method: "POST",
            cookie: chiefCookie,
            body: {
              fromNodeId: leadId,
              toNodeId: `project:${proj.id}`,
              speechAct: "directive",
              hop: 4,
              goalSummary: "超跳数熔断测试",
            },
          })
        ).error?.code,
      ).toBe("topology_hop_limit_exceeded");

      expect(
        (
          await call(app, "/api/v1/agent-topology/dispatch", {
            method: "POST",
            cookie: chiefCookie,
            body: {
              fromNodeId: execId,
              toNodeId: `project:${proj.id}`,
              speechAct: "directive",
              goalSummary: "跨层无直接连线拦截",
            },
          })
        ).error?.code,
      ).toBe("topology_edge_required");

      for (const [fromNodeId, toNodeId, speechAct] of [
        [triageId, `project:${proj.id}`, "directive"],
        [leadId, `project:${proj.id}`, "declare"],
        [leadId, `project:${proj.id}`, "expired"],
        [`project:${proj.id}`, leadId, "directive"],
      ] as const) {
        const invalidAct = await call(app, "/api/v1/agent-topology/dispatch", {
          method: "POST",
          cookie: chiefCookie,
          body: { fromNodeId, toNodeId, speechAct, goalSummary: "言行越权测试" },
        });
        expect(invalidAct.status, `${fromNodeId}->${toNodeId}:${speechAct}`).toBe(409);
        expect(invalidAct.error?.code).toBe("topology_speech_act_not_allowed");
      }

      const missingHost = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: secId,
          toNodeId: triageId,
          speechAct: "query",
          goalSummary: "目标职能节点无宿主工程",
        },
      });
      expect(missingHost.status).toBe(422);
      expect(missingHost.error?.code).toBe("topology_target_missing_host_project");

      // 凭据安检阻断回 422 topology_text_blocked
      const blockedDispatch = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: leadId,
          toNodeId: `project:${proj.id}`,
          speechAct: "directive",
          goalSummary: "外泄测试 STRICT_BLOCK_PAYLOAD",
        },
      });
      expect(blockedDispatch.status).toBe(422);
      expect(blockedDispatch.error?.code).toBe("topology_text_blocked");

      // 2. 合法 down/directive 派单 + dedupeKey 幂等 200 + 合法 peer/query 派单
      const downRes = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: leadId,
          toNodeId: `project:${proj.id}`,
          speechAct: "directive",
          hop: 2,
          deadlineMinutes: 40,
          dedupeKey: "sign-core-audit-1",
          goalSummary: "核查签章导出接口错误码一致性并补齐契约回归测试",
        },
      });
      expect(downRes.status).toBe(201);
      const downBody = (
        downRes.body as {
          dispatch: {
            taskId: string;
            caseKey: string;
            direction: string;
            compiledText: string;
            effectiveSkills: string[];
            deduplicated: boolean;
          };
        }
      ).dispatch;
      expect(downBody).toMatchObject({
        caseKey: `task:${downBody.taskId}`,
        direction: "down",
        effectiveSkills: ["contract-gate", "regression-test"],
        deduplicated: false,
      });
      expect(downBody.compiledText).toContain("[L1 全局总控节点 · 全局总控]");
      expect(downBody.compiledText).toContain("[L2 业务域主管节点 · 研发域主管]");

      const dupRes = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: leadId,
          toNodeId: `project:${proj.id}`,
          speechAct: "directive",
          dedupeKey: "sign-core-audit-1",
          goalSummary: "幂等重试",
        },
      });
      expect(dupRes.status).toBe(200);
      expect(
        (dupRes.body as { dispatch: { taskId: string; deduplicated: boolean } }).dispatch,
      ).toEqual(expect.objectContaining({ taskId: downBody.taskId, deduplicated: true }));

      // 合法横向 peer/query 派单且命中九类凭据脱敏：响应 compiledText 与幂等命中均回显脱敏版、零明文残留
      const leakedGhToken = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`;
      const peerRes = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: triageId,
          toNodeId: secId,
          speechAct: "query",
          dedupeKey: "sec-redact-check-1",
          goalSummary: `请协查跨工程日志脱敏覆盖面，样本令牌 ${leakedGhToken}`,
        },
      });
      expect(peerRes.status).toBe(201);
      const peerPayload = peerRes.body as {
        dispatch: { compiledText: string };
        inspection?: { hits: Array<{ type: string; count: number }> };
      };
      expect(peerPayload.dispatch.compiledText).toContain("[REDACTED:github-token]");
      expect(JSON.stringify(peerRes.body)).not.toContain(leakedGhToken);
      expect(peerPayload.inspection?.hits).toEqual([{ type: "github-token", count: 1 }]);

      const peerDupRes = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: triageId,
          toNodeId: secId,
          speechAct: "query",
          dedupeKey: "sec-redact-check-1",
          goalSummary: `幂等重发仍不得回显明文 ${leakedGhToken}`,
        },
      });
      expect(peerDupRes.status).toBe(200);
      expect(
        (peerDupRes.body as { dispatch: { compiledText: string } }).dispatch.compiledText,
      ).toContain("[REDACTED:github-token]");
      expect(JSON.stringify(peerDupRes.body)).not.toContain(leakedGhToken);

      // 3. 制造一条待接球（system_admin）与一条超期违约（expired），实证工程叶子三项 Stalker 计数谓词
      await call(app, "/api/v1/feedback", {
        method: "POST",
        cookie: eveCookie,
        body: { projectId: proj.id, type: "bug", text: "签章预览按钮响应偏慢" },
      });
      await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: bobCookie,
        body: {
          correlationKey: "custom:topo-short-dl",
          projectId: proj.id,
          toState: "pledge",
          direction: "up",
          deadlineAt: new Date(clk.now().getTime() + 10_000).toISOString(),
          summary: "10 秒承诺",
          idempotencyKey: "topo-dl-1",
        },
      });
      clk.tick(20_000);
      await stalker.service.scanOverdueNow();
      await literature.service.syncNow();

      const snap = await call(app, "/api/v1/agent-topology", { cookie: chiefCookie });
      expect(snap.status).toBe(200);
      const projLeaf = (
        snap.body as {
          nodes: Array<{
            nodeId: string;
            openQueueCount?: number;
            activeStalkerCount?: number;
            pendingBallCount?: number;
            overdueCount?: number;
          }>;
        }
      ).nodes.find((n) => n.nodeId === `project:${proj.id}`);
      // 3 个在途追溯项：队列派单(agent_role / queued) + 意见待接球(system_admin) + 超期承诺(expired)
      expect(projLeaf).toMatchObject({
        openQueueCount: 1,
        activeStalkerCount: 3,
        pendingBallCount: 1,
        overdueCount: 1,
      });

      // Literature 同案卷 task:<taskId> 的 L4_outcome 层同时收录 queue.task.enqueued 与 agent-topology.task.dispatched
      const litCases = await call(app, `/api/v1/literature/cases?projectId=${proj.id}`, {
        cookie: chiefCookie,
      });
      const targetCase = (
        litCases.body as { cases: Array<{ id: string; caseKey: string }> }
      ).cases.find((c) => c.caseKey === `task:${downBody.taskId}`);
      expect(targetCase).toBeDefined();

      const whyRes = await call(app, `/api/v1/literature/cases/${targetCase!.id}/why`, {
        cookie: chiefCookie,
      });
      const outcomeEvents = (
        whyRes.body as { layers: { outcome: Array<{ eventType: string }> } }
      ).layers.outcome.map((e) => e.eventType);
      expect(outcomeEvents).toEqual(
        expect.arrayContaining(["queue.task.enqueued", "agent-topology.task.dispatched"]),
      );

      // 4. 删除被职能节点 hostProjectId 指向且带有连线的工程 hostProj：零 SQL 外键阻塞，删后再次向 secId 派单回 422
      const hostTasks = (
        (await call(app, `/api/v1/projects/${hostProj.id}/queue/tasks`, { cookie: chiefCookie }))
          .body as { tasks: Array<{ id: string }> }
      ).tasks;
      for (const t of hostTasks) {
        await call(app, `/api/v1/projects/${hostProj.id}/queue/tasks/${t.id}/cancel`, {
          method: "POST",
          cookie: chiefCookie,
        });
      }
      expect(
        (
          await call(app, `/api/v1/projects/${hostProj.id}`, {
            method: "DELETE",
            cookie: chiefCookie,
          })
        ).status,
      ).toBe(200);

      const dispatchAfterProjDel = await call(app, "/api/v1/agent-topology/dispatch", {
        method: "POST",
        cookie: chiefCookie,
        body: {
          fromNodeId: triageId,
          toNodeId: secId,
          speechAct: "query",
          goalSummary: "宿主工程删除后再次派单应被 422 优雅拦截",
        },
      });
      expect(dispatchAfterProjDel.status).toBe(422);
      expect(dispatchAfterProjDel.error?.code).toBe("topology_target_missing_host_project");
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
