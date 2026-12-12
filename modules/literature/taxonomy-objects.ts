import {
  ONTOLOGY_OBJECT_TYPES,
  tryFormatOntologyUri,
  type OntologyObjectType,
} from "@nexus/ontology";

/**
 * 文献馆 OCEL 2.0 × 企业纯粹客观本体十类多锚点对象纯提取器
 * （2026-12-11 T-0125 七类基线，2026-12-12 T-0136 扩展至 @nexus/ontology 全部 10 类并对齐 nx:// URI）：
 * 覆盖 project / host / release / feedback / sandbox / ai_route / mcp_server / skill / agent_role / external，
 * 同时供 EventLog 游标消费器与 R223 外部机器事件入库流水线确定性提取与内存去重。
 */

export const LITERATURE_OBJECT_TYPES = ONTOLOGY_OBJECT_TYPES;

export type CaseObjectType = OntologyObjectType;

export const CASE_OBJECT_TYPE_LABELS: Readonly<Record<CaseObjectType, string>> = {
  project: "工程",
  host: "主机",
  release: "发布单",
  feedback: "意见单",
  sandbox: "沙盒",
  ai_route: "AI 路由",
  mcp_server: "MCP 服务器",
  skill: "技能",
  agent_role: "智能体岗位",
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

function cleanExtractedLabel(raw: string, maxLen: number): string {
  return raw.replace(STRIP_CONTROL_CHARS_RE, " ").trim().slice(0, maxLen);
}

function cleanExtractedObjectId(raw: string): string {
  return raw.replace(STRIP_CONTROL_CHARS_RE, "").trim().replace(/\s+/gu, "_").slice(0, 160);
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
    const objectId = cleanExtractedObjectId(item.objectId);
    if (objectId === "" || tryFormatOntologyUri(item.objectType, objectId) === null) continue;
    let label = cleanExtractedLabel(item.label, 200);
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

function pushTopologyNodeObject(
  raw: ExtractedCaseObject[],
  nodeRef: string | undefined,
  label = "",
): void {
  if (nodeRef === undefined || nodeRef === "") return;
  if (nodeRef.startsWith("project:")) {
    const pid = nodeRef.slice("project:".length);
    if (UUID_RE.test(pid)) {
      raw.push({ objectType: "project", objectId: pid, label });
    }
    return;
  }
  raw.push({ objectType: "agent_role", objectId: nodeRef, label });
}

function extractMcpAndTopologyObjects(
  raw: ExtractedCaseObject[],
  event: ExtractableEventRecord,
  p: Record<string, unknown>,
  subjectUuid: string | undefined,
): void {
  const isMcpEvent = event.source === "mcp-gateway" || event.type.startsWith("mcp-gateway.");
  const isMcpApproval =
    event.type.startsWith("cybernetics.approval.") && p.actionKind === "allow_critical_mcp_tool";

  if (isMcpEvent) {
    const skillId =
      uuidOf(p, "skillId") ?? (event.type.includes(".skill.") ? subjectUuid : undefined);
    if (skillId !== undefined) {
      raw.push({
        objectType: "skill",
        objectId: skillId,
        label: strOf(p, "slug") ?? strOf(p, "name") ?? "",
      });
    }
    const serverId =
      uuidOf(p, "serverId") ?? (event.type.includes(".server.") ? subjectUuid : undefined);
    const serverSlug = strOf(p, "serverSlug") ?? strOf(p, "slug");
    if (serverId !== undefined) {
      raw.push({
        objectType: "mcp_server",
        objectId: serverId,
        label: serverSlug ?? strOf(p, "name") ?? "",
      });
    } else if (event.type === "mcp-gateway.rpc.called" && serverSlug !== undefined) {
      raw.push({ objectType: "mcp_server", objectId: serverSlug, label: serverSlug });
    }
    if (Array.isArray(p.globalSkillIds)) {
      for (const item of p.globalSkillIds) {
        if (typeof item === "string" && UUID_RE.test(item)) {
          raw.push({ objectType: "skill", objectId: item, label: "" });
        }
      }
    }
    if (Array.isArray(p.globalServerIds)) {
      for (const item of p.globalServerIds) {
        if (typeof item === "string" && UUID_RE.test(item)) {
          raw.push({ objectType: "mcp_server", objectId: item, label: "" });
        }
      }
    }
  } else {
    const explicitSkillId = strOf(p, "skillId");
    if (explicitSkillId !== undefined) {
      raw.push({
        objectType: "skill",
        objectId: explicitSkillId,
        label: strOf(p, "skillSlug") ?? "",
      });
    }
    const nestedPayload = asObj(p.payload);
    const mcpServerId =
      strOf(p, "mcpServerId") ??
      (isMcpApproval ? (strOf(nestedPayload, "serverId") ?? strOf(p, "targetNode")) : undefined);
    if (mcpServerId !== undefined) {
      raw.push({
        objectType: "mcp_server",
        objectId: mcpServerId,
        label: strOf(nestedPayload, "serverSlug") ?? strOf(p, "serverSlug") ?? "",
      });
    }
  }

  const isTopologyEvent =
    event.source === "agent-topology" || event.type.startsWith("agent-topology.");
  if (isTopologyEvent) {
    const hostProjId = uuidOf(p, "hostProjectId");
    if (hostProjId !== undefined) {
      raw.push({ objectType: "project", objectId: hostProjId, label: "" });
    }
    pushTopologyNodeObject(raw, strOf(p, "nodeId"), strOf(p, "name") ?? "");
    pushTopologyNodeObject(raw, strOf(p, "fromNodeId"));
    pushTopologyNodeObject(raw, strOf(p, "toNodeId"));
  } else {
    const explicitRole = strOf(p, "agentRoleId");
    if (explicitRole !== undefined) {
      raw.push({
        objectType: "agent_role",
        objectId: explicitRole,
        label: strOf(p, "agentRoleName") ?? "",
      });
    }
  }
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

  const isMcpSource = event.source === "mcp-gateway" || event.type.startsWith("mcp-gateway.");
  const isTopologySource =
    event.source === "agent-topology" || event.type.startsWith("agent-topology.");
  const isMcpApproval =
    event.type.startsWith("cybernetics.approval.") && p.actionKind === "allow_critical_mcp_tool";

  const hostId =
    strOf(p, "hostNode") ??
    (!isTopologySource ? strOf(p, "nodeId") : undefined) ??
    (!isMcpApproval ? strOf(p, "targetNode") : undefined) ??
    (!isMcpSource ? strOf(p, "serverId") : undefined);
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
    (event.type.startsWith("cybernetics.approval.") && !isMcpApproval);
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

  extractMcpAndTopologyObjects(raw, event, p, subjectUuid);

  if (Array.isArray(p.objects)) {
    for (const entry of p.objects) {
      const obj = asObj(entry);
      if (isCaseObjectType(obj.objectType) && typeof obj.objectId === "string") {
        raw.push({
          objectType: obj.objectType,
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
  const mcpServerId = strOf(attrs, "mcpServerId");
  if (mcpServerId !== undefined) {
    raw.push({
      objectType: "mcp_server",
      objectId: mcpServerId,
      label: strOf(attrs, "serverSlug") ?? "",
    });
  }
  const skillId = strOf(attrs, "skillId");
  if (skillId !== undefined) {
    raw.push({ objectType: "skill", objectId: skillId, label: strOf(attrs, "skillSlug") ?? "" });
  }
  const agentRoleId = strOf(attrs, "agentRoleId");
  if (agentRoleId !== undefined) {
    raw.push({
      objectType: "agent_role",
      objectId: agentRoleId,
      label: strOf(attrs, "agentRoleName") ?? "",
    });
  }
  if (input.explicitObjects !== undefined) {
    raw.push(...input.explicitObjects);
  }
  return dedupeCaseObjects(raw);
}
