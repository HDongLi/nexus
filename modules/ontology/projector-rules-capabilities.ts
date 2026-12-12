import {
  isOntologyObjectType,
  isOntologyToolMutability,
  tryFormatOntologyUri,
  type OntologyObjectType,
  type OntologyRelation,
} from "@nexus/ontology";
import {
  UUID_RE,
  addHostPlaceholder,
  addProjectPlaceholder,
  shortId,
  strOf,
  uuidOf,
  type Obj,
  type OntologyProjectionPlan,
} from "./projector-plan.ts";

/**
 * 能力网关（Skill / MCP）、智能体组织拓扑与外部遥测事件的纯函数本体物化规则（2026-12-12 T-0134，设计 §2.2.2）。
 * 全文件零 I/O、零 SQL、零业务模块依赖。
 */

function filterObjectTypes(raw: unknown): OntologyObjectType[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<OntologyObjectType>();
  for (const item of raw) {
    if (isOntologyObjectType(item)) seen.add(item);
  }
  return [...seen];
}

function mapTopologyNode(rawNodeId: string): {
  uri: string;
  objectType: "project" | "agent_role";
  objectId: string;
  projectId: string | null;
} | null {
  if (rawNodeId.startsWith("project:")) {
    const projectId = rawNodeId.slice("project:".length);
    if (!UUID_RE.test(projectId)) return null;
    const uri = tryFormatOntologyUri("project", projectId);
    return uri === null ? null : { uri, objectType: "project", objectId: projectId, projectId };
  }
  const uri = tryFormatOntologyUri("agent_role", rawNodeId);
  return uri === null
    ? null
    : { uri, objectType: "agent_role", objectId: rawNodeId, projectId: null };
}

export function planCapabilitiesAndTopologyProjection(
  plan: OntologyProjectionPlan,
  t: string,
  p: Obj,
): OntologyProjectionPlan {
  // 8a. 全局与工程级 Skill（mcp-gateway.*.skill.*）
  if (
    t === "mcp-gateway.catalog.skill.upserted" ||
    t === "mcp-gateway.catalog.skill.deleted" ||
    t === "mcp-gateway.project.skill.upserted" ||
    t === "mcp-gateway.project.skill.deleted"
  ) {
    const skillId = uuidOf(p, "skillId");
    const skillUri = skillId ? tryFormatOntologyUri("skill", skillId) : null;
    const isProject = t.startsWith("mcp-gateway.project.");
    const projectId = isProject ? uuidOf(p, "projectId") : null;
    if (!skillId || !skillUri || (isProject && !projectId)) return { ...plan, skipped: true };
    const isDeleted = t.endsWith(".deleted");
    const slug = strOf(p, "slug");
    const mutability = isOntologyToolMutability(p.mutability) ? p.mutability : undefined;
    const targetObjectTypes = filterObjectTypes(p.targetObjectTypes);
    plan.objects.push({
      uri: skillUri,
      objectType: "skill",
      objectId: skillId,
      projectId: projectId ?? null,
      title: slug,
      fallbackTitle: slug ?? `技能 ${shortId(skillId)}`,
      subtitle: isDeleted ? undefined : strOf(p, "summary"),
      fallbackSubtitle: isProject ? "工程技能" : "全局技能",
      lifecycleState: isDeleted ? "retired" : "active",
      defaultAttributes: {
        scope: isProject ? "project" : "global",
        mutability: "read_only",
        targetObjectTypes: [],
      },
      attributesPatch: {
        scope: isProject ? "project" : "global",
        ...(slug ? { slug } : {}),
        ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
        ...(mutability ? { mutability } : {}),
        ...(targetObjectTypes ? { targetObjectTypes } : {}),
      },
      snapshotSummary: strOf(p, "title") ?? `技能同步（${t}）`,
    });
    if (isProject && projectId) {
      const projectUri = addProjectPlaceholder(plan, projectId);
      if (projectUri) {
        plan.edges.push({
          fromUri: projectUri,
          relation: "exposes_tool",
          toUri: skillUri,
          lifecycleState: isDeleted ? "retired" : "active",
          projectId,
          attributesPatch: { scope: "project" },
        });
      }
    } else if (isDeleted) {
      plan.retireEdges.push({ uri: skillUri, direction: "incoming", relation: "exposes_tool" });
    }
    return plan;
  }

  // 8b. 全局与工程级 MCP 服务器（mcp-gateway.*.server.*）
  if (
    t === "mcp-gateway.catalog.server.upserted" ||
    t === "mcp-gateway.catalog.server.deleted" ||
    t === "mcp-gateway.project.server.upserted" ||
    t === "mcp-gateway.project.server.deleted"
  ) {
    const serverId = uuidOf(p, "serverId");
    const serverUri = serverId ? tryFormatOntologyUri("mcp_server", serverId) : null;
    const isProject = t.startsWith("mcp-gateway.project.");
    const projectId = isProject ? uuidOf(p, "projectId") : null;
    if (!serverId || !serverUri || (isProject && !projectId)) return { ...plan, skipped: true };
    const isDeleted = t.endsWith(".deleted");
    const slug = strOf(p, "slug");
    const transport = strOf(p, "transport");
    const mutability = isOntologyToolMutability(p.mutability) ? p.mutability : undefined;
    const targetObjectTypes = filterObjectTypes(p.targetObjectTypes);
    plan.objects.push({
      uri: serverUri,
      objectType: "mcp_server",
      objectId: serverId,
      projectId: projectId ?? null,
      title: slug,
      fallbackTitle: slug ?? `MCP ${shortId(serverId)}`,
      subtitle: isDeleted ? undefined : strOf(p, "summary"),
      fallbackSubtitle: isProject ? "工程 MCP 服务" : "全局 MCP 服务",
      lifecycleState: isDeleted ? "retired" : "active",
      defaultAttributes: {
        scope: isProject ? "project" : "global",
        mutability: "reversible_write",
        targetObjectTypes: [],
      },
      attributesPatch: {
        scope: isProject ? "project" : "global",
        ...(slug ? { slug } : {}),
        ...(transport ? { transport } : {}),
        ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
        ...(mutability ? { mutability } : {}),
        ...(targetObjectTypes ? { targetObjectTypes } : {}),
      },
      snapshotSummary: strOf(p, "title") ?? `MCP 服务同步（${t}）`,
    });
    if (isProject && projectId) {
      const projectUri = addProjectPlaceholder(plan, projectId);
      if (projectUri) {
        plan.edges.push({
          fromUri: projectUri,
          relation: "exposes_tool",
          toUri: serverUri,
          lifecycleState: isDeleted ? "retired" : "active",
          projectId,
          attributesPatch: { scope: "project" },
        });
      }
    } else if (isDeleted) {
      plan.retireEdges.push({ uri: serverUri, direction: "incoming", relation: "exposes_tool" });
    }
    return plan;
  }

  // 8c. 工程对全局 Skill / MCP 服务器的绑定集合对齐（mcp-gateway.project.bindings.updated）
  if (t === "mcp-gateway.project.bindings.updated") {
    const projectId = uuidOf(p, "projectId");
    const projectUri = projectId ? addProjectPlaceholder(plan, projectId) : null;
    if (!projectId || !projectUri) return { ...plan, skipped: true };
    const rawSkills = Array.isArray(p.globalSkillIds)
      ? p.globalSkillIds
      : Array.isArray(p.skillIds)
        ? p.skillIds
        : [];
    const rawServers = Array.isArray(p.globalServerIds)
      ? p.globalServerIds
      : Array.isArray(p.serverIds)
        ? p.serverIds
        : [];
    const activeGlobalToolUris = new Set<string>();
    for (const item of rawSkills) {
      if (typeof item === "string" && UUID_RE.test(item)) {
        const uri = tryFormatOntologyUri("skill", item);
        if (uri) {
          activeGlobalToolUris.add(uri);
          plan.placeholders.push({
            uri,
            objectType: "skill",
            objectId: item,
            projectId: null,
            defaultTitle: `技能 ${shortId(item)}`,
            defaultSubtitle: "全局技能",
            defaultAttributes: { scope: "global", mutability: "read_only", targetObjectTypes: [] },
            snapshotSummary: "由工程绑定登记全局技能占位",
          });
        }
      }
    }
    for (const item of rawServers) {
      if (typeof item === "string" && UUID_RE.test(item)) {
        const uri = tryFormatOntologyUri("mcp_server", item);
        if (uri) {
          activeGlobalToolUris.add(uri);
          plan.placeholders.push({
            uri,
            objectType: "mcp_server",
            objectId: item,
            projectId: null,
            defaultTitle: `MCP ${shortId(item)}`,
            defaultSubtitle: "全局 MCP 服务",
            defaultAttributes: {
              scope: "global",
              mutability: "reversible_write",
              targetObjectTypes: [],
            },
            snapshotSummary: "由工程绑定登记全局 MCP 服务占位",
          });
        }
      }
    }
    plan.syncGlobalBindings.push({
      projectId,
      projectUri,
      activeGlobalToolUris: [...activeGlobalToolUris],
    });
    return plan;
  }

  // 9a. 智能体组织拓扑职能岗位节点（agent-topology.node.*）
  if (
    t === "agent-topology.node.created" ||
    t === "agent-topology.node.updated" ||
    t === "agent-topology.node.deleted"
  ) {
    const nodeId = strOf(p, "nodeId");
    const roleUri = nodeId ? tryFormatOntologyUri("agent_role", nodeId) : null;
    if (!nodeId || !roleUri) return { ...plan, skipped: true };
    const isDeleted = t === "agent-topology.node.deleted";
    const name = strOf(p, "name");
    const functionalRole = strOf(p, "functionalRole");
    const hasHostProject = "hostProjectId" in p;
    const hostProjectId = hasHostProject ? (uuidOf(p, "hostProjectId") ?? null) : undefined;
    const hasSla = "responseSlaSeconds" in p;
    const responseSlaSeconds =
      typeof p.responseSlaSeconds === "number"
        ? p.responseSlaSeconds
        : p.responseSlaSeconds === null
          ? null
          : undefined;
    plan.objects.push({
      uri: roleUri,
      objectType: "agent_role",
      objectId: nodeId,
      projectId: hostProjectId,
      title: isDeleted ? undefined : name,
      fallbackTitle: name ?? nodeId,
      subtitle: functionalRole,
      lifecycleState: isDeleted ? "retired" : "active",
      defaultAttributes: { responseSlaSeconds: null },
      attributesPatch: {
        ...(functionalRole ? { functionalRole } : {}),
        ...(typeof p.domainCategory === "string" ? { domainCategory: p.domainCategory } : {}),
        ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
        ...(hasSla && responseSlaSeconds !== undefined ? { responseSlaSeconds } : {}),
      },
      snapshotSummary: isDeleted
        ? `智能体岗位已删除（${name ?? nodeId}）`
        : `智能体岗位同步（${t}）`,
    });
    if (isDeleted) {
      plan.retireEdges.push({ uri: roleUri, direction: "both" });
    } else if (hasHostProject) {
      const hostUri = hostProjectId ? addProjectPlaceholder(plan, hostProjectId) : null;
      plan.retireEdges.push({
        uri: roleUri,
        direction: "outgoing",
        relation: "bound_to",
        exceptPeerUris: hostUri ? [hostUri] : [],
      });
      if (hostUri && hostProjectId) {
        plan.edges.push({
          fromUri: roleUri,
          relation: "bound_to",
          toUri: hostUri,
          lifecycleState: "active",
          projectId: hostProjectId,
        });
      }
    }
    return plan;
  }

  // 9b. 智能体组织拓扑督导与协同边（agent-topology.edge.*）
  if (t === "agent-topology.edge.created" || t === "agent-topology.edge.deleted") {
    const fromRaw = strOf(p, "fromNodeId");
    const toRaw = strOf(p, "toNodeId");
    const edgeKind = strOf(p, "edgeKind");
    if (!fromRaw || !toRaw || (edgeKind !== "supervises" && edgeKind !== "collaborates")) {
      return { ...plan, skipped: true };
    }
    const fromMapped = mapTopologyNode(fromRaw);
    const toMapped = mapTopologyNode(toRaw);
    if (!fromMapped || !toMapped) return { ...plan, skipped: true };
    for (const ep of [fromMapped, toMapped]) {
      plan.placeholders.push({
        uri: ep.uri,
        objectType: ep.objectType,
        objectId: ep.objectId,
        projectId: ep.projectId,
        defaultTitle: ep.objectType === "project" ? `工程 ${shortId(ep.objectId)}` : ep.objectId,
        defaultSubtitle: ep.objectType === "project" ? "" : "智能体岗位",
        defaultAttributes: {},
        snapshotSummary: "由组织拓扑边引用登记实体占位",
      });
    }
    const isSupervises = edgeKind === "supervises";
    const fromUri = isSupervises ? toMapped.uri : fromMapped.uri;
    const toUri = isSupervises ? fromMapped.uri : toMapped.uri;
    const relation: OntologyRelation = isSupervises ? "governed_by" : "collaborates_with";
    plan.edges.push({
      fromUri,
      relation,
      toUri,
      lifecycleState: t === "agent-topology.edge.deleted" ? "retired" : "active",
      projectId: toMapped.projectId ?? fromMapped.projectId ?? null,
      attributesPatch: {
        ...(uuidOf(p, "edgeId") ? { edgeId: uuidOf(p, "edgeId") } : {}),
        edgeKind,
      },
    });
    return plan;
  }

  // 10. 文献馆外部遥测入库（literature.telemetry.ingested）
  if (t === "literature.telemetry.ingested") {
    const hostNode = strOf(p, "hostNode");
    const projectId = uuidOf(p, "projectId");
    const hostUri = hostNode ? addHostPlaceholder(plan, hostNode) : null;
    const projectUri = projectId
      ? addProjectPlaceholder(plan, projectId, strOf(p, "projectSlug"))
      : null;
    if (!hostUri && !projectUri) return { ...plan, skipped: true };
    if (hostUri && projectUri && projectId) {
      plan.edges.push({
        fromUri: projectUri,
        relation: "bound_to",
        toUri: hostUri,
        lifecycleState: "active",
        projectId,
      });
    }
    return plan;
  }

  return { ...plan, skipped: true };
}
