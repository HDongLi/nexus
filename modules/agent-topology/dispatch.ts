import {
  STALKER_DEFAULT_MAX_HOPS,
  STALKER_STATE_LABELS,
  applyStalkerSteps,
  type AdvanceStalkerInput,
  type AdvanceStalkerResult,
  type StalkerActorDirection,
  type StalkerMatrixState,
} from "@nexus/stalker";
import { randomUUID } from "node:crypto";
import { AgentTopologyError, agentTopologyErrorCodes } from "./codes.ts";
import { TASK_DISPATCHED } from "./events.ts";
import {
  computeEffectiveLineage,
  resolveTopologyDispatchDeadline,
  type LiveTopologyGraph,
  type ResolvedDispatchDeadline,
} from "./lineage.ts";
import type {
  DispatchTopologyTaskInput,
  TopologyDispatchResult,
  TopologyEdgeView,
  TopologyLineageView,
  TopologyNodeView,
} from "./schemas.ts";
import type {
  AgentTopologyCaller,
  AgentTopologyContext,
  AgentTopologyInspectionHit,
} from "./shared.ts";

/**
 * 受 @nexus/stalker 8×8 言行矩阵与 hop <= 3 硬熔断管辖的确定性派单流水线
 * （2026-12-11 T-0129，铁律 7、设计 §1.3、§1.4、§3.2）。
 */

const MAX_COMPILED_TASK_CODEPOINTS = 18_000;
const MAX_CHARTER_IN_DISPATCH_CODEPOINTS = 12_000;

function sliceCodepoints(value: string, maxCodepoints: number): string {
  const chars = [...value];
  if (chars.length <= maxCodepoints) return value;
  const suffix = "\n...(已按队列上限安全截断)";
  const keep = Math.max(0, maxCodepoints - [...suffix].length);
  return `${chars.slice(0, keep).join("")}${suffix}`;
}

export { resolveTopologyDispatchDeadline, type ResolvedDispatchDeadline };

export interface ResolvedDispatchEdge {
  readonly edge: TopologyEdgeView;
  readonly direction: StalkerActorDirection;
}

/**
 * 由直接拓扑边唯一推导组织言行方向（design.md §3.2）：
 * - from --supervises--> to  => "down"
 * - to   --supervises--> from => "up"
 * - from <--collaborates--> to => "peer"
 */
export function resolveTopologyDispatchEdge(
  edges: readonly TopologyEdgeView[],
  fromNodeId: string,
  toNodeId: string,
): ResolvedDispatchEdge | undefined {
  for (const edge of edges) {
    if (
      edge.edgeKind === "supervises" &&
      edge.fromNodeId === fromNodeId &&
      edge.toNodeId === toNodeId
    ) {
      return { edge, direction: "down" };
    }
    if (
      edge.edgeKind === "supervises" &&
      edge.fromNodeId === toNodeId &&
      edge.toNodeId === fromNodeId
    ) {
      return { edge, direction: "up" };
    }
    if (
      edge.edgeKind === "collaborates" &&
      ((edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId) ||
        (edge.fromNodeId === toNodeId && edge.toNodeId === fromNodeId))
    ) {
      return { edge, direction: "peer" };
    }
  }
  return undefined;
}

/**
 * 按 design.md §1.3 两步校验引理构造 @nexus/stalker 原生步进序列：
 * - STALKER_INITIAL_STATES（opinion/directive/pledge/request）及吸收态（declare/expired）：单步校验；
 * - query 与 report（协议核需已开卷前态且 opinion 在 down/peer/up 三切片均合法）：两步校验 [opinion, speechAct]。
 */
export function validateTopologySpeechAct(params: {
  direction: StalkerActorDirection;
  speechAct: StalkerMatrixState;
  occurredAt: string;
  deadlineAt: string;
}): AdvanceStalkerResult {
  const { direction, speechAct, occurredAt, deadlineAt } = params;
  const steps: AdvanceStalkerInput[] =
    speechAct === "query" || speechAct === "report"
      ? [
          { to: "opinion", direction, occurredAt },
          { to: speechAct, direction, deadlineAt, occurredAt },
        ]
      : [{ to: speechAct, direction, deadlineAt, occurredAt }];
  return applyStalkerSteps(null, steps);
}

export function compileTopologyDispatchText(params: {
  fromNode: TopologyNodeView;
  toNode: TopologyNodeView;
  edge: TopologyEdgeView;
  direction: StalkerActorDirection;
  speechAct: StalkerMatrixState;
  hop: number;
  deadlineMinutes: number;
  deadlineAt: string;
  lineage: TopologyLineageView;
  goalSummary: string;
}): string {
  const actLabel = STALKER_STATE_LABELS[params.speechAct];
  const skillsLine =
    params.lineage.effectiveSkills.length > 0
      ? params.lineage.effectiveSkills.join(", ")
      : "（无显式继承能力标签）";
  const charterBody =
    params.lineage.compiledCharter.trim().length > 0
      ? sliceCodepoints(params.lineage.compiledCharter.trim(), MAX_CHARTER_IN_DISPATCH_CODEPOINTS)
      : "（无上级非空组织宪章规约）";

  const lines = [
    `[组织拓扑受控派单 · ${actLabel} (${params.speechAct}) · 方向 ${params.direction} · 跳数 hop=${String(params.hop)}/${String(STALKER_DEFAULT_MAX_HOPS)}]`,
    `派单路径：${params.fromNode.name} (${params.fromNode.nodeId}) → ${params.toNode.name} (${params.toNode.nodeId}) [边类型：${params.edge.edgeKind}]`,
    `约定死线：${params.deadlineAt}（${String(params.deadlineMinutes)} 分钟）`,
    `生效继承能力标签：${skillsLine}`,
    "",
    "生效上级组织宪章规约：",
    charterBody,
    "",
    "事项执行目标：",
    params.goalSummary.trim(),
  ];
  return sliceCodepoints(lines.join("\n"), MAX_COMPILED_TASK_CODEPOINTS);
}

export async function executeTopologyDispatch(
  ctx: AgentTopologyContext,
  graph: LiveTopologyGraph,
  caller: AgentTopologyCaller,
  input: DispatchTopologyTaskInput,
  traceId?: string | undefined,
): Promise<{
  dispatch: TopologyDispatchResult;
  hits: readonly AgentTopologyInspectionHit[];
}> {
  const fromId = input.fromNodeId.trim();
  const toId = input.toNodeId.trim();

  // 1. 节点存活与 enabled 校验
  const fromNode = graph.nodesById.get(fromId);
  const toNode = graph.nodesById.get(toId);
  if (fromNode === undefined || toNode === undefined) {
    throw new AgentTopologyError(
      404,
      agentTopologyErrorCodes.notFound,
      "拓扑派单的起点或终点节点不存在",
    );
  }
  if (!fromNode.enabled || !toNode.enabled) {
    throw new AgentTopologyError(
      409,
      agentTopologyErrorCodes.nodeDisabled,
      "派单起点或终点职能节点处于停用状态，无法发起受控派单",
    );
  }

  // 2. hop <= 3 硬熔断校验
  const hop = input.hop ?? 1;
  if (hop > STALKER_DEFAULT_MAX_HOPS) {
    throw new AgentTopologyError(
      409,
      agentTopologyErrorCodes.hopLimitExceeded,
      `拓扑派单跳数 hop=${String(hop)} 超出硬熔断上限 ${String(STALKER_DEFAULT_MAX_HOPS)}`,
      { hop, maxHops: STALKER_DEFAULT_MAX_HOPS },
    );
  }

  // 3. 拓扑边寻址推导 down / up / peer
  const resolvedEdge = resolveTopologyDispatchEdge(graph.edges, fromId, toId);
  if (resolvedEdge === undefined) {
    throw new AgentTopologyError(
      409,
      agentTopologyErrorCodes.edgeRequired,
      "起点与终点节点之间不存在直接拓扑连线，禁止跨拓扑越级或私自派单",
    );
  }

  // 4. @nexus/stalker 8×8 矩阵与三维方向切片校验
  const now = ctx.now();
  const occurredAt = now.toISOString();
  const { responseSlaSeconds, deadlineMinutes, deadlineAt } = resolveTopologyDispatchDeadline(
    graph,
    toNode,
    now,
    input.deadlineMinutes,
  );
  const matrixVerdict = validateTopologySpeechAct({
    direction: resolvedEdge.direction,
    speechAct: input.speechAct,
    occurredAt,
    deadlineAt,
  });
  if (!matrixVerdict.ok) {
    throw new AgentTopologyError(
      409,
      agentTopologyErrorCodes.speechActNotAllowed,
      `组织拓扑方向 ${resolvedEdge.direction} 不允许派发言语行为 ${input.speechAct}：${matrixVerdict.message}`,
      {
        direction: resolvedEdge.direction,
        speechAct: input.speechAct,
        stalkerRejectCode: matrixVerdict.code,
        expectedNext: matrixVerdict.expectedNext,
      },
    );
  }

  // 5. 解析执行落点 targetProjectId 并合并有效血缘规约
  let targetProjectId: string;
  if (toNode.kind === "project") {
    targetProjectId = toNode.projectId;
  } else {
    if (toNode.hostProjectId === null || !graph.nodesById.has(`project:${toNode.hostProjectId}`)) {
      throw new AgentTopologyError(
        422,
        agentTopologyErrorCodes.targetMissingHostProject,
        "目标跨工程职能节点尚未绑定有效的承载宿主工程，请先绑定宿主工程后再发起派单",
      );
    }
    targetProjectId = toNode.hostProjectId;
  }

  const lineage = computeEffectiveLineage(graph, toNode.nodeId);
  if (lineage === undefined) {
    throw new AgentTopologyError(404, agentTopologyErrorCodes.notFound, "目标节点不存在");
  }

  const compiledText = compileTopologyDispatchText({
    fromNode,
    toNode,
    edge: resolvedEdge.edge,
    direction: resolvedEdge.direction,
    speechAct: input.speechAct,
    hop,
    deadlineMinutes,
    deadlineAt,
    lineage,
    goalSummary: input.goalSummary,
  });

  // 6. 严守铁律 7：在事务外调用 queue.enqueueInternal，随后发射同 caseKey="task:<taskId>" 事件并 notify()
  const enq = await ctx.deps.queue.enqueueInternal({
    projectId: targetProjectId,
    text: compiledText,
    priority: input.priority ?? "normal",
    source: "agent-topology",
    ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey.trim() }),
    createdById: caller.id,
    traceId,
  });

  if (enq.kind === "blocked") {
    throw new AgentTopologyError(
      422,
      agentTopologyErrorCodes.textBlocked,
      "派单内容或继承规约命中敏感凭据安检规则，已拦截入队",
      { hits: enq.hits },
    );
  }
  if (enq.kind === "invalid") {
    throw new AgentTopologyError(400, agentTopologyErrorCodes.invalidRequest, enq.reason);
  }

  const dispatchId = randomUUID();
  const taskId = enq.taskId;
  const caseKey = `task:${taskId}`;
  const deduplicated = enq.kind === "existing";
  const rawTitle = `组织拓扑受控派单：${fromNode.name} → ${toNode.name}（${STALKER_STATE_LABELS[input.speechAct]} / ${resolvedEdge.direction}）`;
  const safeTitleCheck = ctx.deps.inspect(rawTitle, "in", targetProjectId);
  const safeGoalCheck = ctx.deps.inspect(input.goalSummary.trim(), "in", targetProjectId);
  const safeTitle = safeTitleCheck.verdict === "blocked" ? "组织拓扑受控派单" : safeTitleCheck.text;
  const safeSummary =
    safeGoalCheck.verdict === "blocked" ? "" : sliceCodepoints(safeGoalCheck.text, 240);

  await ctx.emit(
    undefined,
    TASK_DISPATCHED,
    {
      dispatchId,
      taskId,
      caseKey,
      projectId: targetProjectId,
      fromNodeId: fromNode.nodeId,
      toNodeId: toNode.nodeId,
      edgeId: resolvedEdge.edge.id,
      edgeKind: resolvedEdge.edge.edgeKind,
      direction: resolvedEdge.direction,
      speechAct: input.speechAct,
      hop,
      responseSlaSeconds,
      deadlineMinutes,
      deadlineAt,
      deduplicated,
      actorId: caller.id,
      title: safeTitle,
      summary: safeSummary,
    },
    { subject: taskId, traceId, occurredAt },
  );
  ctx.deps.eventLog.notify();

  return {
    dispatch: {
      dispatchId,
      taskId,
      caseKey,
      projectId: targetProjectId,
      fromNodeId: fromNode.nodeId,
      toNodeId: toNode.nodeId,
      edgeId: resolvedEdge.edge.id,
      edgeKind: resolvedEdge.edge.edgeKind,
      direction: resolvedEdge.direction,
      speechAct: input.speechAct,
      hop,
      responseSlaSeconds,
      deadlineMinutes,
      deadlineAt,
      compiledText: enq.text,
      effectiveSkills: lineage.effectiveSkills,
      deduplicated,
    },
    hits: enq.kind === "created" ? enq.hits : [],
  };
}
