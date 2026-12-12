import type { EventRecord } from "@nexus/event-log";
import { tryFormatOntologyUri } from "@nexus/ontology";
import {
  UUID_RE,
  addHostPlaceholder,
  addProjectPlaceholder,
  asObj,
  changeToBool,
  changeToStr,
  shortId,
  strOf,
  uuidOf,
  type Obj,
  type OntologyProjectionPlan,
} from "./projector-plan.ts";

/**
 * 基础设施、研发交付与 AI 路由领域事件（工程、主机、发布、意见、沙盒、AI 网关）的纯函数本体投影规则
 * （2026-12-12 T-0134，设计 §2.2.2）。
 */

export function planCoreProjection(
  plan: OntologyProjectionPlan,
  event: Pick<EventRecord, "type" | "subject">,
  p: Obj,
): OntologyProjectionPlan | null {
  const t = event.type;
  const subjectUuid =
    typeof event.subject === "string" && UUID_RE.test(event.subject) ? event.subject : undefined;

  // 1. 工程生命周期（projects.project.*）
  if (
    t === "projects.project.created" ||
    t === "projects.project.updated" ||
    t === "projects.project.deleted"
  ) {
    const projectId = uuidOf(p, "projectId") ?? subjectUuid;
    const uri = projectId ? tryFormatOntologyUri("project", projectId) : null;
    if (!projectId || !uri) return { ...plan, skipped: true };
    const slug = strOf(p, "slug");
    const changes = asObj(p.changes);
    const displayName = changeToStr(changes, "displayName");
    const avatar = changeToStr(changes, "avatar");
    const isDeleted = t === "projects.project.deleted";
    plan.objects.push({
      uri,
      objectType: "project",
      objectId: projectId,
      projectId,
      title: t === "projects.project.created" ? slug : displayName,
      fallbackTitle: slug ?? `工程 ${shortId(projectId)}`,
      subtitle: slug,
      lifecycleState: isDeleted ? "retired" : "active",
      attributesPatch: {
        ...(slug ? { slug } : {}),
        ...(displayName ? { displayName } : {}),
        ...(avatar ? { avatar } : {}),
      },
      snapshotSummary: isDeleted
        ? `工程已删除（${slug ?? shortId(projectId)}）`
        : `工程事实同步（${t}）`,
    });
    if (isDeleted) plan.retireEdges.push({ uri, direction: "both", alsoByProjectId: projectId });
    return plan;
  }

  // 2. 主机与探活（servers.server.*）
  if (t.startsWith("servers.server.")) {
    const serverId = uuidOf(p, "serverId") ?? subjectUuid;
    const uri = serverId ? tryFormatOntologyUri("host", serverId) : null;
    if (!serverId || !uri) return { ...plan, skipped: true };
    const name = strOf(p, "name");
    const changes = asObj(p.changes);
    const nextName = t === "servers.server.created" ? name : changeToStr(changes, "name");
    const nextBaseUrl = changeToStr(changes, "baseUrl");
    const isDeleted = t === "servers.server.deleted";
    const reachability =
      t === "servers.server.reachable"
        ? "reachable"
        : t === "servers.server.unreachable"
          ? "unreachable"
          : undefined;
    plan.objects.push({
      uri,
      objectType: "host",
      objectId: serverId,
      projectId: null,
      title: nextName,
      fallbackTitle: name ?? `主机 ${shortId(serverId)}`,
      subtitle: nextBaseUrl,
      fallbackSubtitle: "主机",
      lifecycleState: isDeleted ? "retired" : "active",
      defaultAttributes: { reachability: "unknown" },
      attributesPatch: {
        ...(nextName ? { name: nextName } : {}),
        ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
        ...(reachability ? { reachability } : {}),
      },
      snapshotSummary: isDeleted
        ? `主机已退役（${name ?? shortId(serverId)}）`
        : `主机状态同步（${t}）`,
    });
    if (isDeleted) plan.retireEdges.push({ uri, direction: "both" });
    return plan;
  }

  // 3. 部署绑定（deploy.binding.*）
  if (t.startsWith("deploy.binding.")) {
    const projectId = uuidOf(p, "projectId");
    const serverId = uuidOf(p, "serverId");
    const projectUri = projectId ? addProjectPlaceholder(plan, projectId) : null;
    const hostUri = serverId ? addHostPlaceholder(plan, serverId) : null;
    if (!projectId || !serverId || !projectUri || !hostUri) return { ...plan, skipped: true };
    const bindingId = uuidOf(p, "bindingId");
    const changes = asObj(p.changes);
    const autoRelease = changeToBool(changes, "autoRelease");
    const enabled = changeToBool(changes, "enabled");
    const health =
      t === "deploy.binding.up" ? "up" : t === "deploy.binding.down" ? "down" : undefined;
    plan.edges.push({
      fromUri: projectUri,
      relation: "bound_to",
      toUri: hostUri,
      lifecycleState: t === "deploy.binding.deleted" ? "retired" : "active",
      projectId,
      attributesPatch: {
        ...(bindingId ? { bindingId } : {}),
        ...(health ? { health } : {}),
        ...(autoRelease !== undefined ? { autoRelease } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      },
    });
    return plan;
  }

  // 4. 发布单（deploy.release.*）
  if (t.startsWith("deploy.release.")) {
    const releaseId = uuidOf(p, "releaseId");
    const projectId = uuidOf(p, "projectId");
    const serverId = uuidOf(p, "serverId");
    const releaseUri = releaseId ? tryFormatOntologyUri("release", releaseId) : null;
    const projectUri = projectId ? addProjectPlaceholder(plan, projectId) : null;
    const hostUri = serverId ? addHostPlaceholder(plan, serverId) : null;
    if (!releaseId || !projectId || !serverId || !releaseUri || !projectUri || !hostUri) {
      return { ...plan, skipped: true };
    }
    const commit = strOf(p, "commit") ?? "";
    const trigger = strOf(p, "trigger");
    const releaseStatus = t.slice("deploy.release.".length);
    plan.objects.push({
      uri: releaseUri,
      objectType: "release",
      objectId: releaseId,
      projectId,
      title: commit ? `发布 ${commit.slice(0, 7)}` : `发布 ${shortId(releaseId)}`,
      fallbackTitle: `发布 ${shortId(releaseId)}`,
      subtitle: releaseStatus,
      lifecycleState: "active",
      attributesPatch: {
        ...(commit ? { commit } : {}),
        ...(trigger ? { trigger } : {}),
        releaseStatus,
        ...(typeof p.durationMs === "number" ? { durationMs: p.durationMs } : {}),
        ...(strOf(p, "step") ? { failedStep: strOf(p, "step") } : {}),
        ...(strOf(p, "outcome") ? { outcome: strOf(p, "outcome") } : {}),
      },
      snapshotSummary: `发布单状态变迁为 ${releaseStatus}`,
    });
    plan.edges.push(
      {
        fromUri: releaseUri,
        relation: "bound_to",
        toUri: projectUri,
        lifecycleState: "active",
        projectId,
      },
      {
        fromUri: releaseUri,
        relation: "deployed_on",
        toUri: hostUri,
        lifecycleState: "active",
        projectId,
      },
    );
    if (t === "deploy.release.succeeded") {
      plan.edges.push({
        fromUri: projectUri,
        relation: "deployed_on",
        toUri: hostUri,
        lifecycleState: "active",
        projectId,
        attributesPatch: { releaseId, ...(commit ? { commit } : {}) },
      });
    }
    return plan;
  }

  // 5. 意见反馈（feedback.item.*）
  if (
    t === "feedback.item.created" ||
    t === "feedback.item.accepted" ||
    t === "feedback.item.completed" ||
    t === "feedback.item.rejected" ||
    t === "feedback.item.returned" ||
    (t === "feedback.item.replied" && p.reopened === true)
  ) {
    const itemId = uuidOf(p, "itemId");
    const projectId = uuidOf(p, "projectId");
    const itemUri = itemId ? tryFormatOntologyUri("feedback", itemId) : null;
    const projectUri = projectId ? addProjectPlaceholder(plan, projectId) : null;
    if (!itemId || !projectId || !itemUri || !projectUri) return { ...plan, skipped: true };
    const status = t === "feedback.item.replied" ? "reopened" : t.slice("feedback.item.".length);
    const retired = t === "feedback.item.completed" || t === "feedback.item.rejected";
    const fbType = strOf(p, "type");
    plan.objects.push({
      uri: itemUri,
      objectType: "feedback",
      objectId: itemId,
      projectId,
      fallbackTitle: fbType ? `意见（${fbType}）${shortId(itemId)}` : `意见 ${shortId(itemId)}`,
      subtitle: status,
      lifecycleState: retired ? "retired" : "active",
      attributesPatch: {
        feedbackStatus: status,
        ...(fbType ? { feedbackType: fbType } : {}),
        ...(uuidOf(p, "taskId") ? { taskId: uuidOf(p, "taskId") } : {}),
        ...(strOf(p, "mergeCommit") ? { mergeCommit: strOf(p, "mergeCommit") } : {}),
        ...(strOf(p, "cause") ? { returnCause: strOf(p, "cause") } : {}),
      },
      snapshotSummary: `意见状态变迁为 ${status}`,
    });
    plan.edges.push({
      fromUri: itemUri,
      relation: "bound_to",
      toUri: projectUri,
      lifecycleState: "active",
      projectId,
    });
    return plan;
  }

  // 6. 代码沙盒（sessions.sandbox.*）
  if (t.startsWith("sessions.sandbox.")) {
    const sandboxId = uuidOf(p, "sandboxId");
    const projectId = uuidOf(p, "projectId");
    const sandboxUri = sandboxId ? tryFormatOntologyUri("sandbox", sandboxId) : null;
    const projectUri = projectId ? addProjectPlaceholder(plan, projectId) : null;
    if (!sandboxId || !projectId || !sandboxUri || !projectUri) return { ...plan, skipped: true };
    const action = t.slice("sessions.sandbox.".length);
    const retired = t === "sessions.sandbox.merged" || t === "sessions.sandbox.discarded";
    const task = strOf(p, "task");
    const branch = strOf(p, "branch");
    plan.objects.push({
      uri: sandboxUri,
      objectType: "sandbox",
      objectId: sandboxId,
      projectId,
      title: task,
      fallbackTitle: task ?? `沙盒 ${shortId(sandboxId)}`,
      subtitle: branch ?? action,
      lifecycleState: retired ? "retired" : "active",
      attributesPatch: {
        sandboxStatus: action,
        ...(task ? { task } : {}),
        ...(branch ? { branch } : {}),
        ...(strOf(p, "mergeCommit") ? { mergeCommit: strOf(p, "mergeCommit") } : {}),
      },
      snapshotSummary: `沙盒状态变迁为 ${action}`,
    });
    plan.edges.push({
      fromUri: sandboxUri,
      relation: "bound_to",
      toUri: projectUri,
      lifecycleState: "active",
      projectId,
    });
    return plan;
  }

  // 7. AI 网关提供商与路由（ai-gateway.* / cybernetics.route.applied）
  if (
    t === "ai-gateway.provider.created" ||
    t === "ai-gateway.provider.updated" ||
    t === "ai-gateway.provider.deleted"
  ) {
    const providerId = uuidOf(p, "providerId") ?? subjectUuid;
    const objectId = providerId ? `provider:${providerId}` : undefined;
    const uri = objectId ? tryFormatOntologyUri("external", objectId) : null;
    if (!objectId || !uri) return { ...plan, skipped: true };
    const slug = strOf(p, "slug");
    const name =
      t === "ai-gateway.provider.created"
        ? strOf(p, "name")
        : changeToStr(asObj(p.changes), "name");
    const isDeleted = t === "ai-gateway.provider.deleted";
    plan.objects.push({
      uri,
      objectType: "external",
      objectId,
      projectId: null,
      title: name,
      fallbackTitle: name ?? slug ?? `模型提供商 ${shortId(providerId!)}`,
      subtitle: slug ?? "模型提供商",
      lifecycleState: isDeleted ? "retired" : "active",
      attributesPatch: { externalKind: "ai_provider", ...(slug ? { slug } : {}) },
      snapshotSummary: isDeleted ? "模型提供商已退役" : `模型提供商同步（${t}）`,
    });
    if (isDeleted) plan.retireEdges.push({ uri, direction: "incoming", relation: "routes_via" });
    return plan;
  }

  if (
    t === "ai-gateway.route.upserted" ||
    t === "ai-gateway.route.deleted" ||
    t === "cybernetics.route.applied"
  ) {
    const capability =
      strOf(p, "capability") ??
      (typeof event.subject === "string" && event.subject.length > 0 ? event.subject : undefined);
    const node = strOf(p, "targetNode") ?? strOf(p, "hostNode") ?? "local";
    const routeObjectId = capability ? `${node}:${capability}` : undefined;
    const routeUri = routeObjectId ? tryFormatOntologyUri("ai_route", routeObjectId) : null;
    if (!routeObjectId || !routeUri) return { ...plan, skipped: true };
    const isDeleted = t === "ai-gateway.route.deleted";
    const model = strOf(p, "model");
    const providerId = uuidOf(p, "providerId") ?? null;
    plan.objects.push({
      uri: routeUri,
      objectType: "ai_route",
      objectId: routeObjectId,
      projectId: null,
      title: routeObjectId,
      fallbackTitle: routeObjectId,
      subtitle: model,
      fallbackSubtitle: capability,
      lifecycleState: isDeleted ? "retired" : "active",
      attributesPatch: {
        node,
        capability: capability!,
        ...(model ? { model } : {}),
        ...(isDeleted ? {} : { providerId }),
      },
      snapshotSummary: isDeleted
        ? `AI 路由已删除（${routeObjectId}）`
        : `AI 路由同步（${routeObjectId}）`,
    });
    const providerObjId = !isDeleted && providerId ? `provider:${providerId}` : null;
    const providerUri = providerObjId ? tryFormatOntologyUri("external", providerObjId) : null;
    plan.retireEdges.push({
      uri: routeUri,
      direction: "outgoing",
      relation: "routes_via",
      exceptPeerUris: providerUri ? [providerUri] : [],
    });
    if (providerUri && providerObjId) {
      plan.placeholders.push({
        uri: providerUri,
        objectType: "external",
        objectId: providerObjId,
        projectId: null,
        defaultTitle: `模型提供商 ${shortId(providerId!)}`,
        defaultSubtitle: "模型提供商",
        defaultAttributes: { externalKind: "ai_provider" },
        snapshotSummary: "由 AI 路由引用登记外部提供商占位",
      });
      plan.edges.push({
        fromUri: routeUri,
        relation: "routes_via",
        toUri: providerUri,
        lifecycleState: "active",
        projectId: null,
      });
    }
    return plan;
  }

  return null;
}
