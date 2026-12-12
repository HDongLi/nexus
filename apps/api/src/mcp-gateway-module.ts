import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { InspectionModule } from "@nexus/inspection";
import {
  createMcpGatewayModule,
  type DnsLookupAllFn,
  type McpGatewayInspection,
  type McpGatewayModule,
  type McpGatewayRepo,
  type McpGatewayTuning,
  type McpToolGuardrailEvaluator,
} from "@nexus/mcp-gateway";
import type { ProjectsModule } from "@nexus/projects";
import type { Timers } from "@nexus/timers";
import type { Logger } from "pino";
import type { McpGatewayRuntimeConfig } from "./config-mcp-gateway.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关组合根无环接线（2026-12-11 T-0127，设计 §1.4）：
 * 仅注入 db、eventLog、inspection.inspect 与工程两级管理员/可见性只读查询闭包，守住 compose.ts ≤ 390 行。
 */

export interface McpGatewayOptions {
  repo?: McpGatewayRepo | undefined;
  inspect?: McpGatewayInspection | undefined;
  evaluateToolGuardrail?: McpToolGuardrailEvaluator | undefined;
  secretKey?: string | undefined;
  allowLoopback?: boolean | undefined;
  tuning?: Partial<McpGatewayTuning> | undefined;
  timers?: Timers | undefined;
  dnsLookup?: DnsLookupAllFn | undefined;
  platformEnv?: NodeJS.ProcessEnv | undefined;
}

export function wireMcpGateway(
  input: {
    db: Db;
    log: Logger;
    now?: (() => Date) | undefined;
    mcpGatewayConfig?: McpGatewayRuntimeConfig | undefined;
    mcpGateway?: McpGatewayOptions | undefined;
    sessions?: { inspect?: McpGatewayInspection | undefined } | undefined;
  },
  parts: {
    projects: ProjectsModule;
    inspection: InspectionModule;
    eventLog: Pick<EventLog, "emit" | "notify">;
    evaluateToolGuardrail?: McpToolGuardrailEvaluator | undefined;
  },
): McpGatewayModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.mcpGateway;
  const secretKey = options?.secretKey ?? input.mcpGatewayConfig?.secretKey;
  const allowLoopback = options?.allowLoopback ?? input.mcpGatewayConfig?.allowLoopback;
  const evaluateToolGuardrail = options?.evaluateToolGuardrail ?? parts.evaluateToolGuardrail;
  return createMcpGatewayModule({
    db: input.db,
    eventLog: parts.eventLog,
    inspect: options?.inspect ?? input.sessions?.inspect ?? parts.inspection.inspect,
    canEditProject: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
    isProjectAdmin: (projectId, userId) => parts.projects.service.isProjectAdmin(projectId, userId),
    listAdministeredProjectIds: (userId) =>
      parts.projects.service.listAdministeredProjectIds(userId),
    ...(evaluateToolGuardrail === undefined ? {} : { evaluateToolGuardrail }),
    ...(secretKey === undefined ? {} : { secretKey }),
    ...(allowLoopback === undefined ? {} : { allowLoopback }),
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.dnsLookup === undefined ? {} : { dnsLookup: options.dnsLookup }),
    ...(options?.platformEnv === undefined ? {} : { platformEnv: options.platformEnv }),
    log: input.log,
    ...clock,
  });
}
