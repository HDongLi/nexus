import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { CurrentUser } from "@nexus/http-kit";
import type { OntologyObjectType, OntologyToolMutability } from "@nexus/ontology";
import { createRealTimers, type Timers } from "@nexus/timers";
import { builtinCredentialInspection, type McpGatewayInspection } from "./credential-rules.ts";
import { DEFAULT_DEV_SECRET_SEED, deriveGatewayCipherKey } from "./crypto.ts";
import { payloadSchemas, type McpGatewayEventName } from "./events.ts";
import { createMcpGatewayRepo, type McpGatewayRepo } from "./repo.ts";
import type { DnsLookupAllFn } from "./ssrf.ts";

/**
 * 统一 Skill & MCP 网关依赖注入契约、默认调参与事件上下文（2026-12-11 T-0127，设计 §6.1）。
 */

export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

export interface McpGatewayLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  info?(info: Record<string, unknown>, message: string): void;
}

export interface McpGatewayTuning {
  /** 单次 /rpc 请求体字节上限（缺省 256 KiB = 262144）。 */
  readonly maxRpcBodyBytes: number;
  /** 单次上游 MCP HTTP 调用超时毫秒数（缺省 15000 = 15s）。 */
  readonly upstreamTimeoutMs: number;
  /** 单次上游 MCP HTTP 响应体字节上限（缺省 1 MiB = 1048576）。 */
  readonly upstreamMaxResponseBytes: number;
  /** 测试环境是否允许连接 127.0.0.1 / ::1 / localhost 上游（仍永久阻断 169.254.169.254 与私网段）。 */
  readonly allowLoopback: boolean;
}

export const DEFAULT_MCP_GATEWAY_TUNING: Readonly<McpGatewayTuning> = {
  maxRpcBodyBytes: 256 * 1024,
  upstreamTimeoutMs: 15_000,
  upstreamMaxResponseBytes: 1024 * 1024,
  allowLoopback: false,
};

/** 供常驻 OpenHands 会话启动/唤醒挂载的进程内结构（与 modules/sessions 窄端口对齐，零互相 import）。 */
export interface OpenhandsGatewaySkill {
  readonly name: string;
  readonly source: "skill_md";
  readonly path: string;
  readonly content: string;
}

export type OpenhandsGatewayMcpEntry =
  | {
      readonly name: string;
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly transport: "http";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
    };

export interface OpenhandsGatewayCapabilities {
  readonly skills: readonly OpenhandsGatewaySkill[];
  readonly mcpServers: readonly OpenhandsGatewayMcpEntry[];
}

/** 控制芯核统一工具护栏窄回调端口（2026-12-12 T-0137，严守休谟法则：零 import @nexus/cybernetics）。 */
export interface McpToolGuardrailInput {
  readonly projectId: string;
  readonly tokenId: string;
  readonly tokenPrefix: string;
  readonly serverId: string;
  readonly serverSlug: string;
  readonly sourceScope: "global" | "project";
  readonly toolName: string;
  readonly rawToolName: string;
  readonly mutability: OntologyToolMutability;
  readonly targetObjectTypes: readonly OntologyObjectType[];
  readonly traceId?: string | undefined;
}

export type McpToolGuardrailDecision =
  | {
      readonly verdict: "allow";
      readonly ruleId?: string | undefined;
      readonly approvalId?: string | undefined;
    }
  | {
      readonly verdict: "deny";
      readonly ruleId: string;
      readonly reason: string;
    }
  | {
      readonly verdict: "require_approval";
      readonly approvalId: string;
      readonly ruleId: string;
      readonly reason: string;
    };

export type McpToolGuardrailEvaluator = (
  input: McpToolGuardrailInput,
) => Promise<McpToolGuardrailDecision>;

export interface McpGatewayDeps {
  readonly db: Db;
  readonly eventLog: Pick<EventLog, "emit"> & Partial<Pick<EventLog, "notify">>;
  readonly canEditProject: (caller: Caller, projectId: string) => Promise<boolean>;
  readonly isProjectAdmin: (projectId: string, userId: string) => Promise<boolean>;
  readonly listAdministeredProjectIds: (userId: string) => Promise<string[]>;
  readonly evaluateToolGuardrail?: McpToolGuardrailEvaluator | undefined;
  readonly repo?: McpGatewayRepo | undefined;
  readonly inspect?: McpGatewayInspection | undefined;
  readonly secretKey?: string | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly tuning?: Partial<McpGatewayTuning> | undefined;
  readonly timers?: Timers | undefined;
  readonly dnsLookup?: DnsLookupAllFn | undefined;
  readonly platformEnv?: NodeJS.ProcessEnv | undefined;
  readonly log?: McpGatewayLog | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface ResolvedMcpGatewayDeps {
  readonly db: Db;
  readonly eventLog: Pick<EventLog, "emit"> & Partial<Pick<EventLog, "notify">>;
  readonly canEditProject: (caller: Caller, projectId: string) => Promise<boolean>;
  readonly isProjectAdmin: (projectId: string, userId: string) => Promise<boolean>;
  readonly listAdministeredProjectIds: (userId: string) => Promise<string[]>;
  readonly evaluateToolGuardrail: McpToolGuardrailEvaluator | undefined;
  readonly repo: McpGatewayRepo;
  readonly inspect: McpGatewayInspection;
  readonly cipherKey: Buffer;
  readonly tuning: Readonly<McpGatewayTuning>;
  readonly timers: Timers;
  readonly dnsLookup: DnsLookupAllFn | undefined;
  readonly platformEnv: NodeJS.ProcessEnv;
  readonly log: McpGatewayLog;
  readonly now: () => Date;
}

export interface McpGatewayContext {
  readonly deps: ResolvedMcpGatewayDeps;
  readonly cipherKey: Buffer;
  now(): Date;
  emit(
    tx: Tx | undefined,
    type: McpGatewayEventName,
    payload: unknown,
    options: { subject: string; traceId?: string | undefined },
  ): Promise<EventRecord>;
  notifyEvents(): void;
}

const NOOP_LOG: McpGatewayLog = {
  warn: () => undefined,
  error: () => undefined,
};

export function resolveMcpGatewayDeps(input: McpGatewayDeps): ResolvedMcpGatewayDeps {
  const log = input.log ?? NOOP_LOG;
  const platformEnv = input.platformEnv ?? process.env;
  const hasExplicitKey = input.secretKey !== undefined && input.secretKey.trim() !== "";
  if (!hasExplicitKey && platformEnv.NODE_ENV === "production") {
    log.warn(
      { fallbackSeed: DEFAULT_DEV_SECRET_SEED.slice(0, 18) },
      "未配置 NEXUS_MCP_GATEWAY_SECRET_KEY，当前回退至内置派生种子；生产部署请显式配置独立密钥",
    );
  }
  const tuning: Readonly<McpGatewayTuning> = {
    maxRpcBodyBytes: input.tuning?.maxRpcBodyBytes ?? DEFAULT_MCP_GATEWAY_TUNING.maxRpcBodyBytes,
    upstreamTimeoutMs:
      input.tuning?.upstreamTimeoutMs ?? DEFAULT_MCP_GATEWAY_TUNING.upstreamTimeoutMs,
    upstreamMaxResponseBytes:
      input.tuning?.upstreamMaxResponseBytes ?? DEFAULT_MCP_GATEWAY_TUNING.upstreamMaxResponseBytes,
    allowLoopback:
      input.tuning?.allowLoopback ??
      input.allowLoopback ??
      DEFAULT_MCP_GATEWAY_TUNING.allowLoopback,
  };
  return {
    db: input.db,
    eventLog: input.eventLog,
    canEditProject: input.canEditProject,
    isProjectAdmin: input.isProjectAdmin,
    listAdministeredProjectIds: input.listAdministeredProjectIds,
    evaluateToolGuardrail: input.evaluateToolGuardrail,
    repo: input.repo ?? createMcpGatewayRepo(),
    inspect: input.inspect ?? builtinCredentialInspection,
    cipherKey: deriveGatewayCipherKey(input.secretKey),
    tuning,
    timers: input.timers ?? createRealTimers(),
    dnsLookup: input.dnsLookup,
    platformEnv,
    log,
    now: input.now ?? (() => new Date()),
  };
}

export function createMcpGatewayContext(deps: ResolvedMcpGatewayDeps): McpGatewayContext {
  return {
    deps,
    cipherKey: deps.cipherKey,
    now: deps.now,
    async emit(tx, type, payload, options) {
      const schema = payloadSchemas[type];
      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(
          `事件 ${type} 载荷校验失败：${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "mcp-gateway",
          subject: options.subject,
          payload: parsed.data,
          occurredAt: deps.now().toISOString(),
          ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
        },
        tx,
      );
    },
    notifyEvents() {
      deps.eventLog.notify?.();
    },
  };
}
