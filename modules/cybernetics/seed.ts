import { CyberneticsError, cyberneticsErrorCodes } from "./codes.ts";
import { RULE_UPDATED } from "./events.ts";
import type { CyberneticsRuleRow } from "./schema.ts";
import type { CyberneticsRuleView, UpdateCyberneticsRuleInput } from "./schemas.ts";
import {
  ZERO_PROJECT_ID,
  toCyberneticsRuleView,
  type CyberneticsCaller,
  type CyberneticsContext,
} from "./shared.ts";

/**
 * 控制芯核 3 条内置种子规则与不可变版本化更新用例（2026-12-10 T-0121，设计 3B §4.1）。
 */

export const RULE_ID_KUMA_HOST_OFFLINE = "kuma-host-offline-alert" as const;
export const RULE_ID_KUMA_SERVICE_DOWN = "kuma-service-down-diagnose" as const;
export const RULE_ID_GATEWAY_ROUTE_SWITCH = "ai-gateway-health-route-switch" as const;
export const RULE_ID_CRITICAL_MCP_GUARD = "rule-critical-mcp-write-guard" as const;

export interface SeedRuleSpec {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  triggerKind: string;
  actionKind:
    | "alert_only"
    | "enqueue_project_diagnosis"
    | "upsert_ai_gateway_route"
    | "allow_critical_mcp_tool";
  requireApproval: boolean;
  cooldownSeconds: number;
  maxHops: number;
  config: Record<string, unknown>;
}

export const BUILTIN_SEED_RULES: readonly SeedRuleSpec[] = [
  {
    id: RULE_ID_KUMA_HOST_OFFLINE,
    name: "生产整机离线仅告警",
    description:
      "当生产节点整机或跨机监控端点连续无响应时，仅记录文献案卷并告警系统管理员排查电源、网络或隧道，绝不盲目派发工程代码沙盒。",
    enabled: true,
    triggerKind: "kuma.host.down",
    actionKind: "alert_only",
    requireApproval: false,
    cooldownSeconds: 900,
    maxHops: 3,
    config: {},
  },
  {
    id: RULE_ID_KUMA_SERVICE_DOWN,
    name: "单服务连续掉线自动派沙盒排障",
    description:
      "当已登记工程的生产服务连续两次探测掉线时，在 30 分钟冷却与在途互斥护栏内零前置审批自动唤醒研发隔离沙盒定位根因、提交候选修复并交受阻请示回执，保活沙盒待工程管理员预览合入与发布。",
    enabled: true,
    triggerKind: "kuma.service.down",
    actionKind: "enqueue_project_diagnosis",
    requireApproval: false,
    cooldownSeconds: 1800,
    maxHops: 3,
    config: {},
  },
  {
    id: RULE_ID_GATEWAY_ROUTE_SWITCH,
    name: "AI 网关健康降级路由切换确认",
    description:
      "当生产节点或本机 AI 网关健康状态恶化且存在可用备选供应商与模型时，自动生成模型路由切换待确认单，经系统管理员两步确认后跨面签名下发生效。",
    enabled: true,
    triggerKind: "ai-gateway.degraded",
    actionKind: "upsert_ai_gateway_route",
    requireApproval: true,
    cooldownSeconds: 1800,
    maxHops: 3,
    config: {},
  },
  {
    id: RULE_ID_CRITICAL_MCP_GUARD,
    name: "高危关键写 MCP 工具调用控制芯核护栏",
    description:
      "对客观物理可变性命中高危关键写（critical_write）的 MCP tools/call 实施统一护栏裁决：默认生成待确认单待系统管理员两步确认后同作用域放行，也可切换为代码级硬阻断（mode=deny）。",
    enabled: true,
    triggerKind: "mcp-gateway.tools.call",
    actionKind: "allow_critical_mcp_tool",
    requireApproval: true,
    cooldownSeconds: 0,
    maxHops: 3,
    config: {
      targetMutabilities: ["critical_write"],
      mode: "require_approval",
      grantTtlSeconds: 3600,
    },
  },
];

export function buildRuleSnapshot(row: CyberneticsRuleRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    triggerKind: row.triggerKind,
    actionKind: row.actionKind,
    requireApproval: row.requireApproval,
    cooldownSeconds: row.cooldownSeconds,
    maxHops: row.maxHops,
    config: row.config ?? {},
    version: row.version,
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export async function seedRulesAtBoot(ctx: CyberneticsContext): Promise<void> {
  const { db, repo } = ctx.deps;
  const now = ctx.now();
  await db.transaction(async (tx) => {
    for (const spec of BUILTIN_SEED_RULES) {
      const inserted = await repo.insertSeedRuleIfAbsent(tx, {
        id: spec.id,
        name: spec.name,
        description: spec.description,
        enabled: spec.enabled,
        triggerKind: spec.triggerKind,
        actionKind: spec.actionKind,
        requireApproval: spec.requireApproval,
        cooldownSeconds: spec.cooldownSeconds,
        maxHops: spec.maxHops,
        config: spec.config,
        version: 1,
        updatedById: null,
        createdAt: now,
        updatedAt: now,
      });
      if (inserted !== undefined) {
        await repo.insertRuleVersionIfAbsent(tx, {
          ruleId: inserted.id,
          version: 1,
          snapshot: buildRuleSnapshot(inserted),
          actorId: null,
          createdAt: now,
        });
      }
    }
  });
}

export async function updateRuleWithVersion(
  ctx: CyberneticsContext,
  caller: CyberneticsCaller,
  ruleId: string,
  input: UpdateCyberneticsRuleInput,
  traceId: string | undefined,
): Promise<CyberneticsRuleView | undefined> {
  const { db, repo, inspect, eventLog } = ctx.deps;
  const existing = await repo.findRuleById(db, ruleId);
  if (existing === undefined) return undefined;

  if (existing.actionKind === "upsert_ai_gateway_route" && input.requireApproval === false) {
    throw new CyberneticsError(
      422,
      cyberneticsErrorCodes.gatewayApprovalMandatory,
      "修改 AI 网关模型路由表属于高影响操作，强制要求系统管理员两步确认，不可关闭",
    );
  }

  let nextDescription = existing.description;
  if (input.description !== undefined) {
    const trimmed = input.description.trim();
    const checked = inspect(trimmed, "in", ZERO_PROJECT_ID);
    if (checked.verdict === "blocked") {
      throw new CyberneticsError(
        422,
        cyberneticsErrorCodes.textBlocked,
        "安检拦截了规则说明：包含禁止写入的高危凭据内容",
        { hits: checked.hits },
      );
    }
    nextDescription = checked.text;
  }

  const nextEnabled = input.enabled ?? existing.enabled;
  const nextCooldown = input.cooldownSeconds ?? existing.cooldownSeconds;
  const nextRequireApproval =
    existing.actionKind === "upsert_ai_gateway_route"
      ? true
      : (input.requireApproval ?? existing.requireApproval);
  const nextConfig = input.config ?? existing.config ?? {};

  const changed =
    nextEnabled !== existing.enabled ||
    nextCooldown !== existing.cooldownSeconds ||
    nextRequireApproval !== existing.requireApproval ||
    nextDescription !== existing.description ||
    stableJson(nextConfig) !== stableJson(existing.config ?? {});

  if (!changed) {
    return toCyberneticsRuleView(existing);
  }

  const now = ctx.now();
  const nowIso = now.toISOString();
  const nextVersion = existing.version + 1;

  const updated = await db.transaction(async (tx) => {
    const saved = await repo.updateRule(tx, ruleId, {
      enabled: nextEnabled,
      cooldownSeconds: nextCooldown,
      requireApproval: nextRequireApproval,
      description: nextDescription,
      config: nextConfig,
      version: nextVersion,
      updatedById: caller.id,
      updatedAt: now,
    });
    if (saved === undefined) return undefined;

    await repo.insertRuleVersionIfAbsent(tx, {
      ruleId: saved.id,
      version: nextVersion,
      snapshot: buildRuleSnapshot(saved),
      actorId: caller.id,
      createdAt: now,
    });

    await ctx.emit(
      tx,
      RULE_UPDATED,
      {
        ruleId: saved.id,
        version: nextVersion,
        actorId: caller.id,
        enabled: saved.enabled,
        cooldownSeconds: saved.cooldownSeconds,
        requireApproval: saved.requireApproval,
      },
      { subject: saved.id, traceId, occurredAt: nowIso },
    );
    return saved;
  });

  if (updated === undefined) return undefined;
  eventLog.notify();
  return toCyberneticsRuleView(updated);
}
