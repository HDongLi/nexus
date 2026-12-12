import {
  formatOntologyDurationSeconds,
  isOntologyObjectType,
  isOntologyToolMutability,
  mutabilityBadgeOf,
  ontologyObjectTypeLabel,
  type OntologyObjectType,
  type OntologyToolMutability,
} from "./ontology.ts";
import type { CyberneticsRule } from "./cybernetics.ts";

/**
 * 控制芯核 MCP 高危工具护栏确认单 payload 提取、规则模式（require_approval / deny）读写辅助
 * （2026-12-12 T-0138，设计 §5.3 & §6.2；独立于 cybernetics.ts 以严守单文件 ≤ 300 行）。
 */

export type GuardrailRuleMode = "require_approval" | "deny";

export interface ApprovalMcpToolTarget {
  readonly projectId: string;
  readonly serverSlug: string;
  readonly toolName: string;
  readonly rawToolName: string;
  readonly mutability: OntologyToolMutability;
  readonly mutabilityLabel: string;
  readonly targetObjectTypes: readonly OntologyObjectType[];
  readonly targetObjectLabels: readonly string[];
  readonly tokenPrefix: string;
  readonly grantTtlSeconds: number;
  readonly grantTtlLabel: string;
}

export function extractApprovalMcpToolTarget(
  payload: Record<string, unknown>,
  fallbackServerSlug: string,
  fallbackToolName: string | null,
): ApprovalMcpToolTarget {
  const projectId = typeof payload.projectId === "string" ? payload.projectId.trim() : "";
  const serverSlug =
    typeof payload.serverSlug === "string" && payload.serverSlug.trim() !== ""
      ? payload.serverSlug.trim()
      : fallbackServerSlug;
  const toolName =
    typeof payload.toolName === "string" && payload.toolName.trim() !== ""
      ? payload.toolName.trim()
      : (fallbackToolName ?? "未声明工具");
  const rawToolName =
    typeof payload.rawToolName === "string" && payload.rawToolName.trim() !== ""
      ? payload.rawToolName.trim()
      : toolName;
  const mutability: OntologyToolMutability = isOntologyToolMutability(payload.mutability)
    ? payload.mutability
    : "critical_write";
  const rawTargets = Array.isArray(payload.targetObjectTypes) ? payload.targetObjectTypes : [];
  const targetObjectTypes = rawTargets.filter((item): item is OntologyObjectType =>
    isOntologyObjectType(item),
  );
  const tokenPrefix =
    typeof payload.tokenPrefix === "string" && payload.tokenPrefix.trim() !== ""
      ? payload.tokenPrefix.trim()
      : "nxgw_***";
  const grantTtlSeconds =
    typeof payload.grantTtlSeconds === "number" &&
    Number.isInteger(payload.grantTtlSeconds) &&
    payload.grantTtlSeconds >= 60
      ? payload.grantTtlSeconds
      : 3_600;

  return {
    projectId,
    serverSlug,
    toolName,
    rawToolName,
    mutability,
    mutabilityLabel: mutabilityBadgeOf(mutability).label,
    targetObjectTypes,
    targetObjectLabels: targetObjectTypes.map(ontologyObjectTypeLabel),
    tokenPrefix,
    grantTtlSeconds,
    grantTtlLabel: formatOntologyDurationSeconds(grantTtlSeconds),
  };
}

export function extractGuardrailRuleMode(rule: CyberneticsRule): GuardrailRuleMode {
  const mode = rule.config.mode;
  if (mode === "deny") return "deny";
  if (mode === "require_approval") return "require_approval";
  return rule.requireApproval ? "require_approval" : "deny";
}

export function guardrailModeLabelOf(mode: GuardrailRuleMode): string {
  return mode === "deny" ? "代码硬阻断" : "需人工确认";
}

export function buildGuardrailRuleModePatch(
  rule: CyberneticsRule,
  nextMode: GuardrailRuleMode,
): { requireApproval: boolean; config: Record<string, unknown> } {
  return {
    requireApproval: nextMode === "require_approval",
    config: {
      ...rule.config,
      mode: nextMode,
    },
  };
}

export interface PatchCyberneticsRuleBody {
  enabled?: boolean;
  cooldownSeconds?: number;
  requireApproval?: boolean;
  config?: Record<string, unknown>;
}
