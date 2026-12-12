import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { AgentTopologyError, agentTopologyErrorCodes } from "./codes.ts";
import { validateTopologyEdgeAddition, type DagNodeLike } from "./dag.ts";
import { EDGE_CREATED, EDGE_DELETED } from "./events.ts";
import type { CreateTopologyEdgeInput, TopologyEdgeView } from "./schemas.ts";
import { toEdgeView, type AgentTopologyContext } from "./shared.ts";

/**
 * 拓扑有向连线排他锁事务性增删（2026-12-11 T-0129，铁律 7 & 8、设计 §2.3）。
 * 跨模块在册工程查询排在排他事务外执行，事务内先加 LOCK TABLE 排他锁再跑纯函数 DAG 防环与限深校验。
 */

export async function createTopologyEdgeInTx(
  ctx: AgentTopologyContext,
  actorId: string,
  body: CreateTopologyEdgeInput,
  traceId?: string | undefined,
): Promise<TopologyEdgeView> {
  const { deps } = ctx;
  const liveProjects = await deps.projects.listAllProjects();
  try {
    const inserted = await deps.db.transaction(async (tx) => {
      await deps.repo.lockEdgesExclusive(tx);
      const [funcRows, edgeRows] = await Promise.all([
        deps.repo.listNodes(tx),
        deps.repo.listEdges(tx),
      ]);
      const liveNodes: DagNodeLike[] = [
        ...funcRows.map((r) => ({ nodeId: r.id, kind: "functional" as const })),
        ...liveProjects.map((p) => ({ nodeId: `project:${p.id}`, kind: "project" as const })),
      ];
      const verdict = validateTopologyEdgeAddition(liveNodes, edgeRows.map(toEdgeView), {
        fromNodeId: body.fromNodeId,
        toNodeId: body.toNodeId,
        edgeKind: body.edgeKind,
      });
      if (!verdict.ok) {
        throw new AgentTopologyError(
          verdict.status,
          verdict.code,
          verdict.message,
          verdict.details,
        );
      }
      const now = ctx.now();
      const row = await deps.repo.insertEdge(tx, {
        id: randomUUID(),
        fromNodeId: body.fromNodeId.trim(),
        toNodeId: body.toNodeId.trim(),
        edgeKind: body.edgeKind,
        label: (body.label ?? "").trim(),
        createdById: actorId,
        createdAt: now,
      });
      await ctx.emit(
        tx,
        EDGE_CREATED,
        {
          edgeId: row.id,
          fromNodeId: row.fromNodeId,
          toNodeId: row.toNodeId,
          edgeKind: body.edgeKind,
          actorId,
        },
        { subject: row.id, traceId, occurredAt: now.toISOString() },
      );
      return row;
    });
    deps.eventLog.notify();
    return toEdgeView(inserted);
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      throw new AgentTopologyError(
        409,
        agentTopologyErrorCodes.edgeDuplicate,
        "该对节点之间已存在相同类型的拓扑连线",
      );
    }
    throw err;
  }
}

export async function deleteTopologyEdgeInTx(
  ctx: AgentTopologyContext,
  actorId: string,
  edgeId: string,
  traceId?: string | undefined,
): Promise<{ ok: true }> {
  const { deps } = ctx;
  await deps.db.transaction(async (tx) => {
    const deleted = await deps.repo.deleteEdgeById(tx, edgeId);
    if (deleted === undefined) {
      throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这条拓扑连线");
    }
    const now = ctx.now();
    const edgeView = toEdgeView(deleted);
    await ctx.emit(
      tx,
      EDGE_DELETED,
      {
        edgeId: edgeView.id,
        fromNodeId: edgeView.fromNodeId,
        toNodeId: edgeView.toNodeId,
        edgeKind: edgeView.edgeKind,
        actorId,
      },
      { subject: edgeView.id, traceId, occurredAt: now.toISOString() },
    );
  });
  deps.eventLog.notify();
  return { ok: true };
}
