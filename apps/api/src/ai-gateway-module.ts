import {
  createAiGatewayModule,
  type AiGatewayDeps,
  type AiGatewayLimits,
  type AiGatewayModule,
  type AiGatewayRepo,
  type AiGatewayTuning,
  type AiGatewayUsageRepo,
  type EnvLookup,
} from "@nexus/ai-gateway";
import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { Logger } from "pino";

/**
 * AI 网关模块的组合根接线（设计 P5「组合根与运行配置」，2026-12-06）。
 * 照 inspection-module.ts 先例独立存放，避免 compose.ts 超过 400 行上限（铁律 8）。
 */

export interface AiGatewayOptions {
  repo?: AiGatewayRepo;
  usageRepo?: AiGatewayUsageRepo;
  timers?: AiGatewayDeps["timers"];
  env?: EnvLookup;
  limits?: Partial<AiGatewayLimits>;
  tuning?: Partial<AiGatewayTuning>;
}

export interface AiGatewayWiringInput {
  db: Db;
  log: Logger;
  now?: () => Date;
  limits?: Partial<AiGatewayLimits> | undefined;
  aiGateway?: AiGatewayOptions | undefined;
}

export function wireAiGateway(
  input: AiGatewayWiringInput,
  parts: { eventLog: Pick<EventLog, "emit"> },
): AiGatewayModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.aiGateway;
  const mergedLimits =
    input.limits === undefined && options?.limits === undefined
      ? undefined
      : { ...input.limits, ...options?.limits };
  return createAiGatewayModule({
    db: input.db,
    eventLog: parts.eventLog,
    log: input.log,
    ...clock,
    env: options?.env ?? ((name) => process.env[name]),
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.usageRepo === undefined ? {} : { usageRepo: options.usageRepo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(mergedLimits === undefined ? {} : { limits: mergedLimits }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
  });
}
