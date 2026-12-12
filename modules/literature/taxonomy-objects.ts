/**
 * 文献馆 OCEL 2.0 七类多锚点对象纯提取器（2026-12-11 T-0125，设计 §3.2）：
 * 覆盖 project / host / release / feedback / sandbox / ai_route / external 七类业务实体锚点，
 * 同时供 EventLog 游标消费器与 R223 外部机器事件入库流水线确定性提取与内存去重。
 */

export const LITERATURE_OBJECT_TYPES = [
  "project",
  "host",
  "release",
  "feedback",
  "sandbox",
  "ai_route",
  "external",
] as const;

export type CaseObjectType = (typeof LITERATURE_OBJECT_TYPES)[number];

export const CASE_OBJECT_TYPE_LABELS: Readonly<Record<CaseObjectType, string>> = {
  project: "工程",
  host: "主机",
  release: "发布单",
  feedback: "意见单",
  sandbox: "沙盒",
  ai_route: "AI 路由",
  external: "外部标识",
};

const OBJECT_TYPE_SET: ReadonlySet<string> = new Set(LITERATURE_OBJECT_TYPES);
const STRIP_CONTROL_CHARS_RE = /[\p{Cc}\u{2028}\u{2029}]+/gu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCaseObjectType(value: unknown): value is CaseObjectType {
  return typeof value === "string" && OBJECT_TYPE_SET.has(value);
}

export interface ExtractedCaseObject {
  objectType: CaseObjectType;
  objectId: string;
  label: string;
}

export interface ExtractableEventRecord {
  readonly source: string;
  readonly type: string;
  readonly subject?: string | undefined;
  readonly payload: unknown;
}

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

function cleanExtractedText(raw: string, maxLen: number): string {
  return raw.replace(STRIP_CONTROL_CHARS_RE, " ").trim().slice(0, maxLen);
}

/** 统一解析领域事件关联的工程 UUID（覆盖 event.source === "projects" 的 UUID subject 兜底）。 */
export function resolveEventProjectId(
  event: Pick<ExtractableEventRecord, "source" | "subject" | "payload">,
): string | null {
  const p = asObj(event.payload);
  const fromPayload = uuidOf(p, "projectId");
  if (fromPayload !== undefined) return fromPayload;
  if (
    event.source === "projects" &&
    typeof event.subject === "string" &&
    UUID_RE.test(event.subject)
  ) {
    return event.subject;
  }
  return null;
}

export function dedupeCaseObjects(items: readonly ExtractedCaseObject[]): ExtractedCaseObject[] {
  const byKey = new Map<string, ExtractedCaseObject>();
  for (const item of items) {
    const objectId = cleanExtractedText(item.objectId, 160);
    if (objectId === "") continue;
    let label = cleanExtractedText(item.label, 200);
    if (item.objectType === "host" && label === objectId) {
      label = "";
    }
    const key = `${item.objectType}\u0000${objectId}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { objectType: item.objectType, objectId, label });
    } else if (existing.label === "" && label !== "") {
      existing.label = label;
    }
  }
  return [...byKey.values()];
}

export function extractCaseObjectsFromEvent(
  event: ExtractableEventRecord,
  preResolvedProjectId?: string | null,
): ExtractedCaseObject[] {
  const p = asObj(event.payload);
  const raw: ExtractedCaseObject[] = [];

  const projectId = preResolvedProjectId ?? resolveEventProjectId(event);
  if (projectId !== null) {
    raw.push({
      objectType: "project",
      objectId: projectId,
      label: strOf(p, "projectSlug") ?? strOf(p, "slug") ?? "",
    });
  }

  const hostId =
    strOf(p, "hostNode") ?? strOf(p, "nodeId") ?? strOf(p, "targetNode") ?? strOf(p, "serverId");
  if (hostId !== undefined) {
    raw.push({
      objectType: "host",
      objectId: hostId,
      label: strOf(p, "hostName") ?? strOf(p, "serverName") ?? strOf(p, "nodeName") ?? "",
    });
  }

  const subjectUuid =
    typeof event.subject === "string" && UUID_RE.test(event.subject) ? event.subject : undefined;
  const releaseId =
    uuidOf(p, "releaseId") ?? (event.type.startsWith("deploy.release.") ? subjectUuid : undefined);
  if (releaseId !== undefined) {
    const commit = strOf(p, "commit");
    raw.push({
      objectType: "release",
      objectId: releaseId,
      label: commit ? commit.trim().slice(0, 7) : "",
    });
  }

  const feedbackId =
    event.source === "feedback" ? uuidOf(p, "itemId") : uuidOf(p, "feedbackItemId");
  if (feedbackId !== undefined) {
    raw.push({
      objectType: "feedback",
      objectId: feedbackId,
      label: event.source === "feedback" ? (strOf(p, "type") ?? "") : "",
    });
  }

  const sandboxId =
    uuidOf(p, "sandboxId") ??
    (event.type.startsWith("sessions.sandbox.") ? subjectUuid : undefined);
  if (sandboxId !== undefined) {
    raw.push({
      objectType: "sandbox",
      objectId: sandboxId,
      label: strOf(p, "branch") ?? strOf(p, "task") ?? "",
    });
  }

  const isAiRouteEvent =
    event.type.startsWith("ai-gateway.route.") ||
    event.type.startsWith("face-bridge.gateway.") ||
    event.type === "cybernetics.route.applied" ||
    event.type.startsWith("cybernetics.approval.");
  const capability = strOf(p, "capability");
  if (isAiRouteEvent && capability !== undefined) {
    const nodeOrHost =
      strOf(p, "hostNode") ?? strOf(p, "nodeId") ?? strOf(p, "targetNode") ?? "local";
    raw.push({
      objectType: "ai_route",
      objectId: `${nodeOrHost}:${capability}`,
      label: strOf(p, "model") ?? capability,
    });
  }

  if (Array.isArray(p.objects)) {
    for (const entry of p.objects) {
      const obj = asObj(entry);
      if (obj.objectType === "external" && typeof obj.objectId === "string") {
        raw.push({
          objectType: "external",
          objectId: obj.objectId,
          label: typeof obj.label === "string" ? obj.label : "",
        });
      }
    }
  }

  return dedupeCaseObjects(raw);
}

export function extractCaseObjectsFromIngest(input: {
  resolvedProjectId: string | null;
  projectSlug?: string | undefined;
  hostNode?: string | undefined;
  attributes?: Record<string, unknown> | undefined;
  explicitObjects?: readonly ExtractedCaseObject[] | undefined;
}): ExtractedCaseObject[] {
  const attrs = input.attributes ?? {};
  const raw: ExtractedCaseObject[] = [];

  if (input.resolvedProjectId !== null) {
    raw.push({
      objectType: "project",
      objectId: input.resolvedProjectId,
      label: input.projectSlug ?? strOf(attrs, "projectSlug") ?? strOf(attrs, "slug") ?? "",
    });
  }
  if (input.hostNode !== undefined && input.hostNode.trim() !== "") {
    raw.push({ objectType: "host", objectId: input.hostNode, label: "" });
  }
  const releaseId = uuidOf(attrs, "releaseId");
  if (releaseId !== undefined) {
    const commit = strOf(attrs, "commit");
    raw.push({
      objectType: "release",
      objectId: releaseId,
      label: commit ? commit.trim().slice(0, 7) : "",
    });
  }
  const feedbackItemId = uuidOf(attrs, "feedbackItemId");
  if (feedbackItemId !== undefined) {
    raw.push({ objectType: "feedback", objectId: feedbackItemId, label: "" });
  }
  if (input.explicitObjects !== undefined) {
    raw.push(...input.explicitObjects);
  }
  return dedupeCaseObjects(raw);
}
