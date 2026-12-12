import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TASK_DISPATCHED,
  createAgentTopologyModule,
  resolveTopologyDispatchDeadline,
  type FunctionalTopologyNodeView,
  type LiveTopologyGraph,
  type ProjectTopologyNodeView,
  type TopologyEdgeView,
  type TopologyNodeView,
} from "./index.ts";

/**
 * 组织拓扑岗位接球 SLA（response_sla_seconds）折算与派单事件载荷单元测试
 * （2026-12-12 T-0137，设计 §5.2；独立于 agent-topology.test.ts）。
 */

const migrationsFolder = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));
const NOW = new Date("2026-12-12T10:00:00.000Z");
const ISO = NOW.toISOString();

function funcNode(
  nodeId: string,
  name: string,
  extra: Partial<FunctionalTopologyNodeView> = {},
): FunctionalTopologyNodeView {
  return {
    nodeId,
    kind: "functional",
    name,
    functionalRole: "domain_lead",
    swimlane: "mid_domain",
    domainCategory: "",
    charterPrompt: "",
    inheritedSkills: [],
    hostProjectId: null,
    responseSlaSeconds: null,
    enabled: true,
    sortOrder: 0,
    level: 1,
    createdById: null,
    createdAt: ISO,
    updatedAt: ISO,
    ...extra,
  };
}

function projNode(projectId: string, name: string): ProjectTopologyNodeView {
  return {
    nodeId: `project:${projectId}`,
    kind: "project",
    projectId,
    slug: name,
    name,
    avatar: "P",
    swimlane: "bottom_project",
    domainCategory: "",
    enabled: true,
    level: 2,
    openQueueCount: 0,
    activeStalkerCount: 0,
    pendingBallCount: 0,
    overdueCount: 0,
    createdAt: ISO,
    updatedAt: ISO,
  };
}

function edge(
  fromNodeId: string,
  toNodeId: string,
  edgeKind: "supervises" | "collaborates",
): TopologyEdgeView {
  return {
    id: randomUUID(),
    fromNodeId,
    toNodeId,
    edgeKind,
    label: "",
    createdById: null,
    createdAt: ISO,
  };
}

function makeGraph(nodes: TopologyNodeView[], edges: TopologyEdgeView[]): LiveTopologyGraph {
  return { nodes, nodesById: new Map(nodes.map((n) => [n.nodeId, n])), edges };
}

describe("resolveTopologyDispatchDeadline 纯函数：岗位 SLA 初始死线折算（T-0137）", () => {
  it("显式传入 deadlineMinutes 时优先使用显式值，responseSlaSeconds 置 null", () => {
    const target = funcNode("func:sec", "安全审查", { responseSlaSeconds: 180 });
    const graph = makeGraph([target], []);
    expect(resolveTopologyDispatchDeadline(graph, target, NOW, 12)).toEqual({
      responseSlaSeconds: null,
      deadlineMinutes: 12,
      deadlineAt: "2026-12-12T10:12:00.000Z",
    });
  });

  it("未传 deadlineMinutes 时优先按目标职能节点的 responseSlaSeconds 精确到秒折算", () => {
    const parent = funcNode("func:exec", "全局总控", { responseSlaSeconds: 1200 });
    const target = funcNode("func:sec", "安全审查", { responseSlaSeconds: 90 });
    const graph = makeGraph([parent, target], [edge(parent.nodeId, target.nodeId, "supervises")]);
    expect(resolveTopologyDispatchDeadline(graph, target, NOW)).toEqual({
      responseSlaSeconds: 90,
      deadlineMinutes: 2,
      deadlineAt: "2026-12-12T10:01:30.000Z",
    });
  });

  it("目标工程节点继承直属启用态督导上级中最严 responseSlaSeconds，停用上级不参与", () => {
    const pid = "11111111-1111-4111-8111-111111111111";
    const proj = projNode(pid, "billing");
    const lead = funcNode("func:lead", "研发域主管", { responseSlaSeconds: 600 });
    const exec = funcNode("func:exec", "全局总控", { responseSlaSeconds: 1800 });
    const disabledFast = funcNode("func:off", "停用岗位", {
      responseSlaSeconds: 60,
      enabled: false,
    });
    const peerFast = funcNode("func:peer", "横向协同岗位", { responseSlaSeconds: 120 });
    const graph = makeGraph(
      [proj, lead, exec, disabledFast, peerFast],
      [
        edge(lead.nodeId, proj.nodeId, "supervises"),
        edge(exec.nodeId, proj.nodeId, "supervises"),
        edge(disabledFast.nodeId, proj.nodeId, "supervises"),
        edge(peerFast.nodeId, proj.nodeId, "collaborates"),
      ],
    );
    expect(resolveTopologyDispatchDeadline(graph, proj, NOW)).toEqual({
      responseSlaSeconds: 600,
      deadlineMinutes: 10,
      deadlineAt: "2026-12-12T10:10:00.000Z",
    });
  });

  it("目标与直属督导上级均未配置 SLA 时回退默认 30 分钟", () => {
    const pid = "22222222-2222-4222-8222-222222222222";
    const proj = projNode(pid, "plain");
    const lead = funcNode("func:lead", "未设时限主管", { responseSlaSeconds: null });
    const graph = makeGraph([proj, lead], [edge(lead.nodeId, proj.nodeId, "supervises")]);
    expect(resolveTopologyDispatchDeadline(graph, proj, NOW)).toEqual({
      responseSlaSeconds: null,
      deadlineMinutes: 30,
      deadlineAt: "2026-12-12T10:30:00.000Z",
    });
  });
});

describe("agent-topology 持久化 responseSlaSeconds 并经派单写入 EventLog", () => {
  it("创建/PATCH 持久化 responseSlaSeconds，未传 deadlineMinutes 派单自动写入精确 SLA 死线", async () => {
    const dbHandle: DatabaseHandle = await createDatabase({});
    await runMigrations(dbHandle, migrationsFolder);
    try {
      const eventLog = createEventLog({ db: dbHandle.db });
      const projectId = randomUUID();
      const adminId = randomUUID();
      const mod = createAgentTopologyModule({
        db: dbHandle.db,
        eventLog,
        projects: {
          listAllProjects: async () => [
            {
              id: projectId,
              slug: "sla-app",
              displayName: "SLA 验证工程",
              avatar: "S",
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
          projectExists: async (id) => id === projectId,
          isProjectAdmin: async () => true,
          canEditProject: async () => true,
        },
        portal: { listProjectCategories: async () => new Map() },
        queue: {
          countOpenTasks: async () => 0,
          enqueueInternal: async (req) => ({
            kind: "created",
            taskId: randomUUID(),
            text: req.text,
            hits: [],
          }),
        },
        stalker: { listActiveItems: async () => [] },
        inspect: (text) => ({ text, hits: [], verdict: "passed" }),
        now: () => NOW,
      });

      const created = await mod.service.createNode(adminId, {
        name: "快速分诊主管",
        functionalRole: "domain_lead",
        responseSlaSeconds: 420,
      });
      expect(created.node.responseSlaSeconds).toBe(420);

      const updated = await mod.service.updateNode(adminId, created.node.nodeId, {
        responseSlaSeconds: 300,
      });
      expect(updated.node.responseSlaSeconds).toBe(300);

      await mod.service.createEdge(adminId, {
        fromNodeId: created.node.nodeId,
        toNodeId: `project:${projectId}`,
        edgeKind: "supervises",
      });

      const dispatched = await mod.service.dispatchTask(
        { id: adminId, isAdmin: true, groupIds: [] },
        {
          fromNodeId: created.node.nodeId,
          toNodeId: `project:${projectId}`,
          speechAct: "directive",
          goalSummary: "核验按直属上级岗位 SLA 自动计算初始死线",
        },
      );
      expect(dispatched.dispatch).toMatchObject({
        responseSlaSeconds: 300,
        deadlineMinutes: 5,
        deadlineAt: "2026-12-12T10:05:00.000Z",
      });

      const events = await eventLog.listAfter({ afterId: 0, limit: 20 });
      const dispatchEvent = events.find((e) => e.type === TASK_DISPATCHED);
      expect(dispatchEvent?.payload).toMatchObject({
        responseSlaSeconds: 300,
        deadlineMinutes: 5,
        deadlineAt: "2026-12-12T10:05:00.000Z",
      });
    } finally {
      await dbHandle.close();
    }
  }, 30_000);
});
