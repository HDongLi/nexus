import type { Tx } from "@nexus/db";
import type { EventRecord } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { CASE_PHASE_TRANSITIONED, CASE_TAXONOMY_UPDATED, TELEMETRY_INGESTED } from "./events.ts";
import type { CausalLayer, LiteratureSeverity } from "./schemas.ts";
import { ZERO_PROJECT_ID, type LiteratureContext } from "./shared.ts";
import { emitPhaseTransitionIfEscalated } from "./taxonomy-admin.ts";
import {
  INTENT_GENRE_LABELS,
  classifyCaseIntentGenre,
  deriveCaseBusinessDomain,
  extractCaseObjectsFromEvent,
  isIntentGenre,
  resolveEventProjectId,
  type ExtractedCaseObject,
} from "./taxonomy.ts";

/**
 * 全站 EventLog 确定性案卷归并器、四层（L1..L4）因果分类与单飞游标消费者
 * （2026-12-10 T-0120，ADR 0008、设计 3A §4.2）。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SANDBOX_TASK_TAG_RE = /^task-([0-9a-f]{12})-\d+$/i;

function asObj(val: unknown): Record<string, unknown> {
  return val !== null && typeof val === "object" ? (val as Record<string, unknown>) : {};
}

function strOf(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function uuidOf(obj: Record<string, unknown>, key: string): string | undefined {
  const v = strOf(obj, key);
  return v !== undefined && UUID_RE.test(v) ? v : undefined;
}

function stripCycleSuffix(key: string): string {
  return key.replace(/:r\d+$/, "");
}

export function classifyCausalLayer(eventType: string, source: string): CausalLayer {
  if (
    eventType === TELEMETRY_INGESTED ||
    eventType === "feedback.item.created" ||
    eventType === "feedback.item.replied" ||
    eventType === "ai-gateway.health.changed" ||
    eventType === "face-bridge.gateway.health-changed" ||
    eventType === "face-bridge.gateway.synced" ||
    eventType === "deploy.binding.down" ||
    eventType === "deploy.binding.up" ||
    eventType === "deploy.auto.blocked" ||
    eventType === "inspection.model.flagged" ||
    eventType === "inspection.model.unanswered" ||
    eventType === "sessions.message.redacted"
  ) {
    return "L1_signal";
  }

  if (
    eventType === CASE_PHASE_TRANSITIONED ||
    eventType === "cybernetics.evaluation.recorded" ||
    eventType === "cybernetics.rule.updated" ||
    eventType === "stalker.item.overdue"
  ) {
    return "L2_judgment";
  }

  if (
    eventType === "stalker.item.stepped" ||
    eventType.startsWith("cybernetics.approval.") ||
    eventType === "feedback.item.accepted" ||
    eventType === "feedback.item.rejected" ||
    eventType === "feedback.item.questioned" ||
    eventType === "feedback.item.noted" ||
    eventType === "feedback.item.returned" ||
    eventType === "sessions.sandbox.merged" ||
    eventType === "sessions.sandbox.discarded" ||
    eventType === "sessions.sandbox.conflicted" ||
    source === "projects" ||
    source === "identity" ||
    eventType === CASE_TAXONOMY_UPDATED ||
    eventType.startsWith("app-tasks.token.") ||
    eventType.startsWith("literature.token.")
  ) {
    return "L3_decision";
  }

  return "L4_outcome";
}

export function inferEventSeverity(
  eventType: string,
  p: Record<string, unknown>,
): LiteratureSeverity {
  const explicit = strOf(p, "severity");
  if (explicit === "critical" || explicit === "warn" || explicit === "info") return explicit;
  if (
    eventType === "stalker.item.overdue" ||
    eventType === "deploy.release.failed" ||
    eventType === "deploy.binding.down" ||
    eventType === "queue.task.failed"
  ) {
    return "critical";
  }
  if (
    eventType === "cybernetics.approval.failed" ||
    eventType === "sessions.sandbox.conflicted" ||
    eventType === "queue.task.waiting" ||
    eventType === "sessions.message.redacted" ||
    eventType === "inspection.model.flagged" ||
    (eventType === "cybernetics.evaluation.recorded" &&
      String(p.verdict ?? "").startsWith("breaker_"))
  ) {
    return "warn";
  }
  return "info";
}

function summarizeEvent(
  event: EventRecord,
  p: Record<string, unknown>,
): {
  title: string;
  summary: string;
} {
  const explicitTitle = strOf(p, "title");
  const explicitSummary = strOf(p, "summary") ?? strOf(p, "detail") ?? "";
  if (explicitTitle) {
    return { title: explicitTitle, summary: explicitSummary };
  }

  switch (event.type) {
    case "stalker.item.stepped":
      return {
        title: `球权步进：${String(p.fromState ?? "init")} → ${String(p.toState ?? "")}（${String(p.direction ?? "")}）`,
        summary: `状态 ${String(p.status ?? "")}，当前球权归属 ${String(p.ballKind ?? "")}`,
      };
    case "stalker.item.overdue":
      return {
        title: `死线违约吹哨（前态 ${String(p.fromState ?? "")}）`,
        summary: `死线 ${String(p.deadlineAt ?? "")} 已超期 ${String(p.overdueMs ?? 0)} ms`,
      };
    case "cybernetics.evaluation.recorded":
      return {
        title: `控制芯核规则评估：${String(p.ruleId ?? "")} v${String(p.ruleVersion ?? 1)} → ${String(p.verdict ?? "")}`,
        summary: strOf(p, "detail") ?? "",
      };
    case "cybernetics.approval.created":
      return {
        title: `生成待确认单：${String(p.actionKind ?? event.type)}`,
        summary: strOf(p, "summary") ?? "",
      };
    case "cybernetics.approval.decided":
      return {
        title: `待确认单已裁决：${String(p.decision ?? "")}`,
        summary: `目标节点 ${String(p.targetNode ?? "local")}，操作人 ${String(p.actorId ?? "")}`,
      };
    case "sessions.receipt.recorded":
      return {
        title: `6 键回执落库（结论：${String(p.status ?? "")}）`,
        summary: `回执序号 #${String(p.receiptSeq ?? "")}，候选提问数 ${String(p.asksCount ?? 0)}`,
      };
    case "literature.case.tagged":
      return {
        title: `人工现实反馈打标：${p.verdict === "valid" ? "有效处置" : "误报噪音"}`,
        summary: `标注人 ${String(p.actorId ?? "")}`,
      };
    case CASE_TAXONOMY_UPDATED: {
      const domainLabel = strOf(p, "businessDomain") ?? "未归域";
      const genreLabel = isIntentGenre(p.intentGenre)
        ? INTENT_GENRE_LABELS[p.intentGenre]
        : String(p.intentGenre ?? "");
      const prevDomain = strOf(p, "previousBusinessDomain") ?? "未归域";
      const prevGenre = isIntentGenre(p.previousIntentGenre)
        ? INTENT_GENRE_LABELS[p.previousIntentGenre]
        : String(p.previousIntentGenre ?? "");
      return {
        title: `人工分类校准：${domainLabel} · ${genreLabel}`,
        summary: `原分类 ${prevDomain} · ${prevGenre}，校准人 ${String(p.actorId ?? "")}`,
      };
    }
    default:
      return {
        title: `领域事件：${event.type}`,
        summary: explicitSummary,
      };
  }
}

export async function archiveEventInTx(
  ctx: LiteratureContext,
  tx: Tx,
  event: EventRecord,
  inheritedProjectDomain?: string,
): Promise<{ phaseTransitioned: boolean }> {
  // R223 首次入库与意图相变升格均已在原事务内直接写入对应因果条目，跳过自身事件防重复
  if (event.type === TELEMETRY_INGESTED || event.type === CASE_PHASE_TRANSITIONED) {
    return { phaseTransitioned: false };
  }

  const { repo, taxonomyRepo, inspect } = ctx.deps;
  if ((await repo.findEntryByEventId(tx, event.id)) !== undefined) {
    return { phaseTransitioned: false };
  }

  const p = asObj(event.payload);
  const projectId = resolveEventProjectId(event);
  const hostNode = strOf(p, "hostNode") ?? strOf(p, "nodeId") ?? strOf(p, "targetNode") ?? null;
  const actorId = uuidOf(p, "actorId") ?? null;
  const feedbackItemId =
    event.source === "feedback" ? uuidOf(p, "itemId") : uuidOf(p, "feedbackItemId");
  const taskId = uuidOf(p, "taskId");
  const sandboxId = uuidOf(p, "sandboxId");
  const sessionId = uuidOf(p, "sessionId");
  const approvalId = uuidOf(p, "approvalId");
  const dedupeKey = strOf(p, "dedupeKey");

  // 四级确定性关联键解析（设计 3A §4.2 第 1 条）
  let caseKey: string | undefined;
  const rawExplicitKey = strOf(p, "caseKey") ?? strOf(p, "correlationKey");
  if (rawExplicitKey) {
    caseKey = stripCycleSuffix(rawExplicitKey);
  } else if (feedbackItemId) {
    caseKey = `feedback:${feedbackItemId}`;
  } else if (dedupeKey && dedupeKey.startsWith("feedback:")) {
    caseKey = dedupeKey;
  } else if (event.type.startsWith("face-bridge.gateway.")) {
    const cap = strOf(p, "capability");
    caseKey = `gateway:${hostNode ?? "unknown"}${cap ? `:${cap}` : ""}`;
  } else if (
    event.type === "ai-gateway.health.changed" ||
    event.type.startsWith("ai-gateway.route.")
  ) {
    const cap = strOf(p, "capability");
    caseKey = `gateway:local${cap ? `:${cap}` : ""}`;
  }

  if (!caseKey) {
    const byChain = await repo.findCaseByEntityChain(tx, {
      approvalId,
      sandboxId,
      taskId,
      sessionId,
      feedbackItemId,
    });
    if (byChain) {
      caseKey = byChain.caseKey;
    }
  }

  if (!caseKey && projectId) {
    const tagCandidate = strOf(p, "name") ?? strOf(p, "task");
    const tagMatch = tagCandidate ? SANDBOX_TASK_TAG_RE.exec(tagCandidate) : null;
    if (tagMatch?.[1]) {
      const byPrefix = await repo.findCaseByTaskPrefix(tx, projectId, tagMatch[1].toLowerCase());
      if (byPrefix) caseKey = byPrefix.caseKey;
    }
  }

  if (!caseKey && event.traceId) {
    const byTrace = await repo.findCaseByTraceId(tx, event.traceId);
    if (byTrace) caseKey = byTrace.caseKey;
  }

  if (!caseKey) {
    if (approvalId) caseKey = `approval:${approvalId}`;
    else if (taskId) caseKey = `task:${taskId}`;
    else if (sandboxId) caseKey = `sandbox:${sandboxId}`;
    else if (sessionId) caseKey = `session:${sessionId}`;
    else caseKey = `event:${event.source}:${String(event.id)}`;
  }

  const rawText = summarizeEvent(event, p);
  const inspectProj = projectId ?? ZERO_PROJECT_ID;
  const checkedTitle = inspect(rawText.title, "out", inspectProj);
  const checkedSummary = inspect(rawText.summary, "out", inspectProj);
  const redacted = checkedTitle.verdict !== "passed" || checkedSummary.verdict !== "passed";
  const safeTitle =
    checkedTitle.verdict === "blocked" ? `[已拦截事件标题 ${event.type}]` : checkedTitle.text;
  const safeSummary =
    checkedSummary.verdict === "blocked" ? "[已拦截事件摘要]" : checkedSummary.text;

  const causalLayer = classifyCausalLayer(event.type, event.source);
  const severity = inferEventSeverity(event.type, p);
  const occurredDate = new Date(event.occurredAt);
  const derivedDomain = deriveCaseBusinessDomain({
    explicitDomain: p.businessDomain,
    inheritedProjectDomain,
    source: event.source,
    eventType: event.type,
    projectId,
  });
  const classifiedGenre = classifyCaseIntentGenre({
    currentGenre: null,
    taxonomyOverridden: false,
    explicitGenre: p.intentGenre,
    source: event.source,
    eventType: event.type,
    externalIngest: false,
    payload: p,
  });

  const { caseRow, previousIntentGenre } = await repo.upsertCaseOnEntry(tx, {
    id: randomUUID(),
    caseKey,
    title: safeTitle,
    projectId,
    hostNode,
    primarySource: event.source,
    latestKind: event.type,
    severity,
    highConfidenceDomain: derivedDomain.highConfidenceDomain,
    fallbackDomain: derivedDomain.fallbackDomain,
    intentGenreCandidate: classifiedGenre.candidate,
    feedbackItemId: feedbackItemId ?? null,
    taskId: taskId ?? null,
    sandboxId: sandboxId ?? null,
    sessionId: sessionId ?? null,
    approvalId: approvalId ?? null,
    traceId: event.traceId ?? null,
    occurredAt: occurredDate,
  });

  const rawObjects = extractCaseObjectsFromEvent(event, projectId);
  if (rawObjects.length > 0) {
    const safeObjects: ExtractedCaseObject[] = [];
    for (const item of rawObjects) {
      const checkedId = inspect(item.objectId, "out", inspectProj);
      if (checkedId.verdict === "blocked") continue;
      const checkedLabel = inspect(item.label, "out", inspectProj);
      safeObjects.push({
        objectType: item.objectType,
        objectId: checkedId.text.slice(0, 160),
        label: checkedLabel.verdict === "blocked" ? "" : checkedLabel.text.slice(0, 200),
      });
    }
    if (safeObjects.length > 0) {
      await taxonomyRepo.upsertCaseObjects(tx, caseRow.id, safeObjects, occurredDate);
    }
  }

  await repo.insertEntry(tx, {
    caseId: caseRow.id,
    eventId: event.id,
    source: event.source,
    externalId: null,
    eventType: event.type,
    causalLayer,
    severity,
    projectId: projectId ?? caseRow.projectId,
    hostNode: hostNode ?? caseRow.hostNode,
    actorId,
    traceId: event.traceId ?? null,
    title: safeTitle,
    summary: safeSummary,
    attributes: p,
    redacted,
    occurredAt: occurredDate,
  });

  const phaseTransitioned = await emitPhaseTransitionIfEscalated(ctx, tx, {
    caseRow,
    previousIntentGenre,
    projectId: projectId ?? caseRow.projectId,
    hostNode: hostNode ?? caseRow.hostNode,
    triggerEventType: event.type,
    traceId: event.traceId,
    occurredDate,
    occurredIso: event.occurredAt,
  });
  return { phaseTransitioned };
}
