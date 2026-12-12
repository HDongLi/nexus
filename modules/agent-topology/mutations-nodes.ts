import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { AgentTopologyError, agentTopologyErrorCodes } from "./codes.ts";
import { computeTopologyLevels } from "./dag.ts";
import { NODE_CREATED, NODE_DELETED, NODE_UPDATED } from "./events.ts";
import type {
  CreateTopologyNodeInput,
  FunctionalTopologyNodeView,
  UpdateTopologyNodeInput,
} from "./schemas.ts";
import {
  ZERO_PROJECT_ID,
  toEdgeView,
  toFunctionalNodeView,
  type AgentTopologyContext,
  type AgentTopologyInspectionHit,
} from "./shared.ts";

/**
 * 跨工程职能节点事务性 CRUD（2026-12-11 T-0129，铁律 7 & 8、设计 §2.1）。
 * 全部跨模块只读查询排在 db.transaction 外部执行，杜绝 PGlite 单连接嵌套死锁。
 */

export interface MutateNodeOutcome {
  readonly node: FunctionalTopologyNodeView;
  readonly hits: readonly AgentTopologyInspectionHit[];
}

function normalizeSkills(skills: readonly string[] | undefined): string[] {
  if (skills === undefined) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of skills) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function assertMutableFunctionalNodeId(nodeId: string): void {
  if (nodeId.startsWith("project:")) {
    throw new AgentTopologyError(
      400,
      agentTopologyErrorCodes.projectNodeImmutable,
      "在册工程节点由平台实时自动物化，不支持直接修改或删除",
    );
  }
}

async function assertHostProjectExists(
  ctx: AgentTopologyContext,
  hostProjectId: string | null,
): Promise<void> {
  if (hostProjectId === null) return;
  if (!(await ctx.deps.projects.projectExists(hostProjectId))) {
    throw new AgentTopologyError(
      422,
      agentTopologyErrorCodes.hostProjectNotFound,
      "指定的承载宿主工程不存在",
    );
  }
}

function inspectCharterOrThrow(
  ctx: AgentTopologyContext,
  rawCharter: string,
  hostProjectId: string | null,
): { text: string; hits: readonly AgentTopologyInspectionHit[] } {
  const trimmed = rawCharter.trim();
  if (trimmed.length === 0) return { text: "", hits: [] };
  const checked = ctx.deps.inspect(trimmed, "in", hostProjectId ?? ZERO_PROJECT_ID);
  if (checked.verdict === "blocked") {
    throw new AgentTopologyError(
      422,
      agentTopologyErrorCodes.textBlocked,
      "职责宪章摘要命中敏感凭据安检规则，已拦截入库",
      { hits: checked.hits },
    );
  }
  return { text: checked.text, hits: checked.hits };
}

export async function createFunctionalNode(
  ctx: AgentTopologyContext,
  actorId: string,
  body: CreateTopologyNodeInput,
  traceId?: string | undefined,
): Promise<MutateNodeOutcome> {
  const { deps } = ctx;
  const hostProjectId = body.hostProjectId ?? null;
  const responseSlaSeconds = body.responseSlaSeconds ?? null;
  await assertHostProjectExists(ctx, hostProjectId);
  const checked = inspectCharterOrThrow(ctx, body.charterPrompt ?? "", hostProjectId);
  const name = body.name.trim();
  const domainCategory = (body.domainCategory ?? "").trim();
  const inheritedSkills = normalizeSkills(body.inheritedSkills);
  const enabled = body.enabled ?? true;
  const sortOrder = body.sortOrder ?? 0;
  const now = ctx.now();
  const nodeId = `func:${randomUUID()}`;

  try {
    const inserted = await deps.db.transaction(async (tx) => {
      const row = await deps.repo.insertNode(tx, {
        id: nodeId,
        name,
        functionalRole: body.functionalRole,
        domainCategory,
        charterPrompt: checked.text,
        inheritedSkills,
        hostProjectId,
        responseSlaSeconds,
        enabled,
        sortOrder,
        createdById: actorId,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.emit(
        tx,
        NODE_CREATED,
        {
          nodeId,
          name,
          functionalRole: body.functionalRole,
          domainCategory,
          hostProjectId,
          responseSlaSeconds,
          enabled,
          actorId,
        },
        { subject: nodeId, traceId, occurredAt: now.toISOString() },
      );
      return row;
    });
    deps.eventLog.notify();
    return { node: toFunctionalNodeView(inserted, 1), hits: checked.hits };
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      throw new AgentTopologyError(
        409,
        agentTopologyErrorCodes.nodeNameTaken,
        "该职能节点名称已被占用，请更换名称",
      );
    }
    throw err;
  }
}

export async function updateFunctionalNode(
  ctx: AgentTopologyContext,
  actorId: string,
  rawNodeId: string,
  patch: UpdateTopologyNodeInput,
  traceId?: string | undefined,
): Promise<MutateNodeOutcome> {
  const { deps } = ctx;
  const nodeId = rawNodeId.trim();
  assertMutableFunctionalNodeId(nodeId);
  if (patch.hostProjectId !== undefined) {
    await assertHostProjectExists(ctx, patch.hostProjectId);
  }

  try {
    const outcome = await deps.db.transaction(async (tx) => {
      const existing = await deps.repo.findNodeById(tx, nodeId);
      if (existing === undefined) {
        throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这个职能节点");
      }
      const nextHostProjectId =
        patch.hostProjectId === undefined ? existing.hostProjectId : patch.hostProjectId;
      const nextResponseSlaSeconds =
        patch.responseSlaSeconds === undefined
          ? (existing.responseSlaSeconds ?? null)
          : patch.responseSlaSeconds;
      const charterCheck =
        patch.charterPrompt === undefined
          ? { text: existing.charterPrompt, hits: [] as const }
          : inspectCharterOrThrow(ctx, patch.charterPrompt, nextHostProjectId);
      const nextName = patch.name === undefined ? existing.name : patch.name.trim();
      const nextRole = patch.functionalRole ?? existing.functionalRole;
      const nextCategory =
        patch.domainCategory === undefined ? existing.domainCategory : patch.domainCategory.trim();
      const nextSkills =
        patch.inheritedSkills === undefined
          ? existing.inheritedSkills
          : normalizeSkills(patch.inheritedSkills);
      const nextEnabled = patch.enabled ?? existing.enabled;
      const nextSortOrder = patch.sortOrder ?? existing.sortOrder;

      const [allNodes, allEdges] = await Promise.all([
        deps.repo.listNodes(tx),
        deps.repo.listEdges(tx),
      ]);
      const nodeIds = new Set<string>(allNodes.map((n) => n.id));
      for (const e of allEdges) {
        nodeIds.add(e.fromNodeId);
        nodeIds.add(e.toNodeId);
      }
      const levelOut = computeTopologyLevels(nodeIds, allEdges.map(toEdgeView));
      const level = Math.min(4, levelOut.hasCycle ? 1 : (levelOut.levels.get(nodeId) ?? 1));

      const unchanged =
        nextName === existing.name &&
        nextRole === existing.functionalRole &&
        nextCategory === existing.domainCategory &&
        charterCheck.text === existing.charterPrompt &&
        sameStringArray(nextSkills, existing.inheritedSkills) &&
        nextHostProjectId === existing.hostProjectId &&
        nextResponseSlaSeconds === (existing.responseSlaSeconds ?? null) &&
        nextEnabled === existing.enabled &&
        nextSortOrder === existing.sortOrder;

      if (unchanged) {
        return {
          node: toFunctionalNodeView(existing, level),
          hits: charterCheck.hits,
          changed: false,
        };
      }

      const now = ctx.now();
      const updated = await deps.repo.updateNode(tx, nodeId, {
        name: nextName,
        functionalRole: nextRole,
        domainCategory: nextCategory,
        charterPrompt: charterCheck.text,
        inheritedSkills: nextSkills,
        hostProjectId: nextHostProjectId,
        responseSlaSeconds: nextResponseSlaSeconds,
        enabled: nextEnabled,
        sortOrder: nextSortOrder,
        updatedAt: now,
      });
      const row = updated ?? existing;
      await ctx.emit(
        tx,
        NODE_UPDATED,
        {
          nodeId,
          name: row.name,
          functionalRole: row.functionalRole as FunctionalTopologyNodeView["functionalRole"],
          domainCategory: row.domainCategory,
          hostProjectId: row.hostProjectId,
          responseSlaSeconds: row.responseSlaSeconds ?? null,
          enabled: row.enabled,
          actorId,
        },
        { subject: nodeId, traceId, occurredAt: now.toISOString() },
      );
      return { node: toFunctionalNodeView(row, level), hits: charterCheck.hits, changed: true };
    });
    if (outcome.changed) deps.eventLog.notify();
    return { node: outcome.node, hits: outcome.hits };
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      throw new AgentTopologyError(
        409,
        agentTopologyErrorCodes.nodeNameTaken,
        "该职能节点名称已被占用，请更换名称",
      );
    }
    throw err;
  }
}

export async function deleteFunctionalNode(
  ctx: AgentTopologyContext,
  actorId: string,
  rawNodeId: string,
  traceId?: string | undefined,
): Promise<{ ok: true; removedEdgeCount: number }> {
  const { deps } = ctx;
  const nodeId = rawNodeId.trim();
  assertMutableFunctionalNodeId(nodeId);
  const removedEdgeCount = await deps.db.transaction(async (tx) => {
    const existing = await deps.repo.findNodeById(tx, nodeId);
    if (existing === undefined) {
      throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "没有这个职能节点");
    }
    const removed = await deps.repo.deleteEdgesTouchingNode(tx, nodeId);
    await deps.repo.deleteNodeById(tx, nodeId);
    const now = ctx.now();
    await ctx.emit(
      tx,
      NODE_DELETED,
      { nodeId, name: existing.name, removedEdgeCount: removed, actorId },
      { subject: nodeId, traceId, occurredAt: now.toISOString() },
    );
    return removed;
  });
  deps.eventLog.notify();
  return { ok: true, removedEdgeCount };
}
