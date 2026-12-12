import type { Executor, Tx } from "@nexus/db";
import { asc, eq, or, sql } from "drizzle-orm";
import {
  agentTopologyEdges,
  agentTopologyNodes,
  type AgentTopologyEdgeRow,
  type AgentTopologyNodeRow,
  type NewAgentTopologyEdgeRow,
  type NewAgentTopologyNodeRow,
} from "./schema.ts";

/**
 * 组织拓扑模块唯一 SQL 仓储（2026-12-11 T-0129，铁律 4、设计 §2.2–§2.3）。
 * 新增连线在排他锁事务内执行 LOCK TABLE "agent_topology_edges" IN EXCLUSIVE MODE，
 * 确保 PGlite 与真 PostgreSQL 双驱动一致阻断并发成环。
 */

export interface AgentTopologyNodePatch {
  readonly name: string;
  readonly functionalRole: string;
  readonly domainCategory: string;
  readonly charterPrompt: string;
  readonly inheritedSkills: string[];
  readonly hostProjectId: string | null;
  readonly responseSlaSeconds: number | null;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly updatedAt: Date;
}

export interface AgentTopologyRepo {
  listNodes(exec: Executor): Promise<AgentTopologyNodeRow[]>;
  findNodeById(exec: Executor, nodeId: string): Promise<AgentTopologyNodeRow | undefined>;
  insertNode(exec: Executor, row: NewAgentTopologyNodeRow): Promise<AgentTopologyNodeRow>;
  updateNode(
    exec: Executor,
    nodeId: string,
    patch: AgentTopologyNodePatch,
  ): Promise<AgentTopologyNodeRow | undefined>;
  deleteNodeById(exec: Executor, nodeId: string): Promise<boolean>;

  lockEdgesExclusive(tx: Tx): Promise<void>;
  listEdges(exec: Executor): Promise<AgentTopologyEdgeRow[]>;
  insertEdge(exec: Executor, row: NewAgentTopologyEdgeRow): Promise<AgentTopologyEdgeRow>;
  deleteEdgeById(exec: Executor, edgeId: string): Promise<AgentTopologyEdgeRow | undefined>;
  deleteEdgesTouchingNode(exec: Executor, nodeId: string): Promise<number>;
}

export function createAgentTopologyRepo(): AgentTopologyRepo {
  return {
    async listNodes(exec) {
      return exec
        .select()
        .from(agentTopologyNodes)
        .orderBy(
          asc(agentTopologyNodes.sortOrder),
          asc(agentTopologyNodes.createdAt),
          asc(agentTopologyNodes.id),
        );
    },

    async findNodeById(exec, nodeId) {
      const rows = await exec
        .select()
        .from(agentTopologyNodes)
        .where(eq(agentTopologyNodes.id, nodeId))
        .limit(1);
      return rows[0];
    },

    async insertNode(exec, row) {
      const inserted = await exec.insert(agentTopologyNodes).values(row).returning();
      const first = inserted[0];
      if (first === undefined) throw new Error("职能节点写入后未返回记录");
      return first;
    },

    async updateNode(exec, nodeId, patch) {
      const updated = await exec
        .update(agentTopologyNodes)
        .set({
          name: patch.name,
          functionalRole: patch.functionalRole,
          domainCategory: patch.domainCategory,
          charterPrompt: patch.charterPrompt,
          inheritedSkills: patch.inheritedSkills,
          hostProjectId: patch.hostProjectId,
          responseSlaSeconds: patch.responseSlaSeconds,
          enabled: patch.enabled,
          sortOrder: patch.sortOrder,
          updatedAt: patch.updatedAt,
        })
        .where(eq(agentTopologyNodes.id, nodeId))
        .returning();
      return updated[0];
    },

    async deleteNodeById(exec, nodeId) {
      const deleted = await exec
        .delete(agentTopologyNodes)
        .where(eq(agentTopologyNodes.id, nodeId))
        .returning();
      return deleted.length > 0;
    },

    async lockEdgesExclusive(tx) {
      await tx.execute(sql`LOCK TABLE "agent_topology_edges" IN EXCLUSIVE MODE`);
    },

    async listEdges(exec) {
      return exec
        .select()
        .from(agentTopologyEdges)
        .orderBy(asc(agentTopologyEdges.createdAt), asc(agentTopologyEdges.id));
    },

    async insertEdge(exec, row) {
      const inserted = await exec.insert(agentTopologyEdges).values(row).returning();
      const first = inserted[0];
      if (first === undefined) throw new Error("拓扑连线写入后未返回记录");
      return first;
    },

    async deleteEdgeById(exec, edgeId) {
      const deleted = await exec
        .delete(agentTopologyEdges)
        .where(eq(agentTopologyEdges.id, edgeId))
        .returning();
      return deleted[0];
    },

    async deleteEdgesTouchingNode(exec, nodeId) {
      const deleted = await exec
        .delete(agentTopologyEdges)
        .where(
          or(eq(agentTopologyEdges.fromNodeId, nodeId), eq(agentTopologyEdges.toNodeId, nodeId)),
        )
        .returning();
      return deleted.length;
    },
  };
}
