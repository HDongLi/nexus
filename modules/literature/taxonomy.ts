/**
 * 文献馆三层同心圆事项分类体系纯函数核（2026-12-11 T-0125，设计 §3.1–§3.3）：
 * 1. 外层一：企业五大业务职能域清洗校验（与门户 category 同构）与三级确定性推导；
 * 2. 外层二：转出 taxonomy-objects.ts 的 OCEL 2.0 七类多锚点对象确定性提取器；
 * 3. 中层：五大变更意图题材与单调升格偏序格（incident > governance > remediation > evolution > creation）。
 */

export {
  CASE_OBJECT_TYPE_LABELS,
  LITERATURE_OBJECT_TYPES,
  dedupeCaseObjects,
  extractCaseObjectsFromEvent,
  extractCaseObjectsFromIngest,
  isCaseObjectType,
  resolveEventProjectId,
  type CaseObjectType,
  type ExtractableEventRecord,
  type ExtractedCaseObject,
} from "./taxonomy-objects.ts";

export const LITERATURE_BUSINESS_DOMAIN_PRESETS = [
  "产品与研发",
  "销售与合同",
  "生产与质量",
  "财务与人力",
  "运营与通用",
] as const;

export type LiteratureBusinessDomainPreset = (typeof LITERATURE_BUSINESS_DOMAIN_PRESETS)[number];

export const BUSINESS_DOMAIN_MAX_CODEPOINTS = 32;
export const UNCLASSIFIED_BUSINESS_DOMAIN_FILTER = "__unclassified__" as const;

export const LITERATURE_INTENT_GENRES = [
  "creation",
  "evolution",
  "remediation",
  "incident",
  "governance",
] as const;

export type IntentGenre = (typeof LITERATURE_INTENT_GENRES)[number];

export const INTENT_GENRE_LABELS: Readonly<Record<IntentGenre, string>> = {
  creation: "创设",
  evolution: "演进",
  remediation: "纠偏",
  incident: "应急",
  governance: "治理",
};

export const INTENT_GENRE_PRIORITY_RANK: Readonly<Record<IntentGenre, number>> = {
  incident: 5,
  governance: 4,
  remediation: 3,
  evolution: 2,
  creation: 1,
};

const FORBIDDEN_CONTROL_CHARS_RE = /[\p{Cc}\u{2028}\u{2029}]/u;
const INTENT_GENRE_SET: ReadonlySet<string> = new Set(LITERATURE_INTENT_GENRES);

const RD_BUSINESS_DOMAIN_SOURCES: ReadonlySet<string> = new Set([
  "sessions",
  "queue",
  "projects",
  "project-docs",
  "preview-relay",
  "deploy",
  "app-tasks",
  "batch-dispatch",
  "feedback",
]);

const INTERNAL_PLATFORM_SOURCES: ReadonlySet<string> = new Set([
  ...RD_BUSINESS_DOMAIN_SOURCES,
  "inspection",
  "servers",
  "ai-gateway",
  "face-bridge",
  "cybernetics",
  "backup",
  "dr-extension",
  "data-jobs",
  "data-map",
  "identity",
  "people",
  "portal",
  "system",
  "stalker",
  "literature",
  "agent-topology",
  "mcp-gateway",
]);

const INCIDENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "kuma.host.down",
  "kuma.service.down",
  "kuma.host.recovered",
  "kuma.service.recovered",
  "deploy.release.failed",
  "deploy.release.interrupted",
  "deploy.binding.down",
  "servers.server.unreachable",
  "backup.run.failed",
  "dr-extension.run.failed",
  "preview-relay.instance.failed",
]);

const GOVERNANCE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "projects.admins.changed",
  "projects.collaborators.changed",
  "projects.access.changed",
  "projects.visibility.changed",
  "servers.visibility.changed",
  "cybernetics.rule.updated",
  "cybernetics.approval.created",
  "cybernetics.approval.decided",
  "cybernetics.approval.failed",
  "cybernetics.route.applied",
  "ai-gateway.config.updated",
  "ai-gateway.route.upserted",
  "ai-gateway.route.deleted",
  "ai-gateway.provider.updated",
  "ai-gateway.provider.deleted",
  "ai-gateway.app.updated",
  "ai-gateway.app.token.rotated",
  "ai-gateway.app.revoked",
  "face-bridge.gateway.synced",
  "inspection.config.updated",
  "portal.entry.updated",
  "deploy.binding.updated",
  "deploy.binding.deleted",
  "literature.token.updated",
  "literature.token.rotated",
  "literature.token.revoked",
  "app-tasks.token.updated",
  "app-tasks.token.rotated",
  "app-tasks.token.revoked",
  "identity.user.updated",
  "identity.user.disabled",
  "identity.user.enabled",
  "identity.user.deleted",
  "identity.user.password.reset",
  "identity.password.reset",
  "identity.token.revoked",
]);

const REMEDIATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "stalker.item.overdue",
  "inspection.model.flagged",
  "inspection.model.unanswered",
  "sessions.message.redacted",
  "sessions.sandbox.conflicted",
  "deploy.auto.blocked",
  "batch-dispatch.batch.blocked",
  "queue.task.failed",
  "data-jobs.job.failed",
]);

const CREATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "projects.project.created",
  "servers.server.created",
  "deploy.binding.created",
  "ai-gateway.provider.created",
  "ai-gateway.app.created",
  "literature.token.created",
  "app-tasks.token.created",
  "sessions.assistant.created",
  "identity.user.created",
  "identity.token.created",
  "system.started",
]);

const CARRIER_EVENT_TYPES: ReadonlySet<string> = new Set([
  "stalker.item.stepped",
  "cybernetics.evaluation.recorded",
  "literature.case.tagged",
  "literature.case.taxonomy-updated",
  "literature.case.phase-transitioned",
  "sessions.session.started",
  "sessions.session.stopped",
  "sessions.session.archived",
  "sessions.message.sent",
  "sessions.receipt.recorded",
  "queue.task.dispatched",
  "queue.task.pinned",
  "queue.task.waiting",
  "queue.task.resumed",
  "queue.task.done",
  "queue.task.canceled",
  "deploy.binding.up",
  "servers.server.reachable",
  "identity.login.succeeded",
  "identity.login.failed",
  "identity.logout",
  "identity.password.changed",
  "identity.user.bridge-synced",
  "identity.session.bridge-exchanged",
]);

export type BusinessDomainValidation = { ok: true; value: string } | { ok: false; message: string };

export function hasForbiddenControlChars(raw: string): boolean {
  return FORBIDDEN_CONTROL_CHARS_RE.test(raw);
}

export function isIntentGenre(value: unknown): value is IntentGenre {
  return typeof value === "string" && INTENT_GENRE_SET.has(value);
}

export function validateBusinessDomain(raw: string): BusinessDomainValidation {
  if (hasForbiddenControlChars(raw)) {
    return { ok: false, message: "业务职能域不能包含控制字符或换行" };
  }
  const value = raw.trim();
  if ([...value].length > BUSINESS_DOMAIN_MAX_CODEPOINTS) {
    return {
      ok: false,
      message: `业务职能域最多 ${String(BUSINESS_DOMAIN_MAX_CODEPOINTS)} 个码点`,
    };
  }
  return { ok: true, value };
}

export interface DeriveCaseBusinessDomainInput {
  explicitDomain?: unknown;
  inheritedProjectDomain?: string | undefined;
  source: string;
  eventType: string;
  projectId: string | null;
}

export interface DerivedCaseBusinessDomain {
  highConfidenceDomain: string;
  fallbackDomain: string;
  initialDomain: string;
}

export function deriveCaseBusinessDomain(
  input: DeriveCaseBusinessDomainInput,
): DerivedCaseBusinessDomain {
  let highConfidenceDomain = "";
  if (typeof input.explicitDomain === "string") {
    const checked = validateBusinessDomain(input.explicitDomain);
    if (checked.ok && checked.value !== "") {
      highConfidenceDomain = checked.value;
    }
  }
  if (
    highConfidenceDomain === "" &&
    input.projectId !== null &&
    typeof input.inheritedProjectDomain === "string"
  ) {
    const checked = validateBusinessDomain(input.inheritedProjectDomain);
    if (checked.ok && checked.value !== "") {
      highConfidenceDomain = checked.value;
    }
  }

  let fallbackDomain: string;
  if (input.source === "inspection" || input.eventType.startsWith("deploy.auto.blocked")) {
    fallbackDomain = "生产与质量";
  } else if (RD_BUSINESS_DOMAIN_SOURCES.has(input.source)) {
    fallbackDomain = "产品与研发";
  } else if (input.source === "stalker" || input.source === "literature") {
    fallbackDomain = "";
  } else {
    fallbackDomain = "运营与通用";
  }

  return {
    highConfidenceDomain,
    fallbackDomain,
    initialDomain: highConfidenceDomain !== "" ? highConfidenceDomain : fallbackDomain,
  };
}

export interface ClassifyCaseIntentGenreInput {
  currentGenre: IntentGenre | null;
  taxonomyOverridden: boolean;
  explicitGenre?: unknown;
  source: string;
  eventType: string;
  severity?: "info" | "warn" | "critical" | undefined;
  externalIngest?: boolean | undefined;
  payload?: Record<string, unknown> | undefined;
}

export interface ClassifiedIntentGenre {
  candidate: IntentGenre | null;
  nextGenre: IntentGenre;
  rank: number;
}

function inferSingleEventGenreCandidate(input: ClassifyCaseIntentGenreInput): IntentGenre | null {
  if (isIntentGenre(input.explicitGenre)) {
    return input.explicitGenre;
  }
  const isExternal = input.externalIngest ?? !INTERNAL_PLATFORM_SOURCES.has(input.source);
  const p = input.payload;

  if (
    INCIDENT_EVENT_TYPES.has(input.eventType) ||
    (input.eventType === "ai-gateway.health.changed" &&
      (p?.to === "down" || p?.to === "degraded")) ||
    (input.eventType === "face-bridge.gateway.health-changed" &&
      (p?.overallHealth === "down" || p?.overallHealth === "degraded")) ||
    (isExternal && input.severity === "critical")
  ) {
    return "incident";
  }

  if (GOVERNANCE_EVENT_TYPES.has(input.eventType) || input.source === "agent-topology") {
    return "governance";
  }

  if (
    input.source === "feedback" ||
    REMEDIATION_EVENT_TYPES.has(input.eventType) ||
    input.eventType.startsWith("deploy.auto.blocked") ||
    (isExternal && input.severity === "warn")
  ) {
    return "remediation";
  }

  if (CREATION_EVENT_TYPES.has(input.eventType)) {
    return "creation";
  }

  if (CARRIER_EVENT_TYPES.has(input.eventType)) {
    return null;
  }

  return "evolution";
}

export function classifyCaseIntentGenre(
  input: ClassifyCaseIntentGenreInput,
): ClassifiedIntentGenre {
  if (input.taxonomyOverridden && input.currentGenre !== null) {
    return { candidate: null, nextGenre: input.currentGenre, rank: 0 };
  }
  const candidate = inferSingleEventGenreCandidate(input);
  const rank = candidate === null ? 0 : INTENT_GENRE_PRIORITY_RANK[candidate];
  if (input.currentGenre === null) {
    return { candidate, nextGenre: candidate ?? "evolution", rank };
  }
  if (candidate === null) {
    return { candidate: null, nextGenre: input.currentGenre, rank: 0 };
  }
  const nextGenre =
    INTENT_GENRE_PRIORITY_RANK[candidate] > INTENT_GENRE_PRIORITY_RANK[input.currentGenre]
      ? candidate
      : input.currentGenre;
  return { candidate, nextGenre, rank };
}
