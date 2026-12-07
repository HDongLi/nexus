import { z } from "zod";

/**
 * AI 网关模块环境变量字段与上限换算辅助（2026-12-07 rebase 到 main 拆出：P1/P3/P5 合入后守住 config.ts ≤ 400 行，铁律 8）。
 * config.ts 原样展开字段并转出 aiGatewayLimitsOf，外部调用方不变。
 */
export const aiGatewayEnvFields = {
  /** AI 网关全局同时在途上游中继上限（GW-38，2026-12-06）。 */
  AI_GATEWAY_CONCURRENCY: z.coerce.number().int().min(1).max(128).default(4),
  /** AI 网关单次中继总超时，秒（GW-39，2026-12-06）。 */
  AI_GATEWAY_RELAY_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(3600).default(600),
  /** AI 网关单次 POST 中继请求体上限，MiB（GW-35，对齐边缘 nginx 24m 线，2026-12-06）。 */
  AI_GATEWAY_MAX_BODY_MIB: z.coerce.number().int().min(1).max(128).default(20),
  /** AI 网关用量明细留存天数（GW-50，2026-12-06）。 */
  AI_GATEWAY_USAGE_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
};

export interface AiGatewayLimitsConfig {
  AI_GATEWAY_CONCURRENCY: number;
  AI_GATEWAY_RELAY_TIMEOUT_SECONDS: number;
  AI_GATEWAY_MAX_BODY_MIB: number;
  AI_GATEWAY_USAGE_RETENTION_DAYS: number;
}

/** AI 网关四项运行参数换算成模块上限形状（设计 P5「组合根与运行配置」，2026-12-06）。 */
export function aiGatewayLimitsOf(config: AiGatewayLimitsConfig): {
  concurrency: number;
  relayTimeoutMs: number;
  maxBodyBytes: number;
  usageRetentionDays: number;
} {
  return {
    concurrency: config.AI_GATEWAY_CONCURRENCY,
    relayTimeoutMs: config.AI_GATEWAY_RELAY_TIMEOUT_SECONDS * 1000,
    maxBodyBytes: config.AI_GATEWAY_MAX_BODY_MIB * 1024 * 1024,
    usageRetentionDays: config.AI_GATEWAY_USAGE_RETENTION_DAYS,
  };
}
