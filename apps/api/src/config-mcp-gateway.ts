import { z } from "zod";

/**
 * 统一 Skill & MCP 反向代理安全网关环境变量解析（2026-12-11 T-0127，设计 §1.4 & §3.2–§3.3）：
 * - NEXUS_MCP_GATEWAY_SECRET_KEY：派生 AES-256-GCM 32 字节对称加密密钥（空串按未配处理）；
 * - NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK：测试与端到端环境显式开启回环（127.0.0.1 / ::1 / localhost）上游支持，
 *   仍永久硬阻断 169.254.169.254 与私网段。
 */

export interface McpGatewayRuntimeConfig {
  readonly secretKey?: string | undefined;
  readonly allowLoopback: boolean;
}

const booleanFlagEnv = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined || raw.trim() === "") return false;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
    if (normalized === "0" || normalized === "false") return false;
    ctx.addIssue({
      code: "custom",
      message: "仅允许 true / false / 1 / 0",
    });
    return z.NEVER;
  });

export const mcpGatewayEnvFields = {
  NEXUS_MCP_GATEWAY_SECRET_KEY: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value)),
  NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK: booleanFlagEnv,
};

export interface McpGatewayEnvSlice {
  NEXUS_MCP_GATEWAY_SECRET_KEY?: string | undefined;
  NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK: boolean;
}

export function mcpGatewayConfigOf(config: McpGatewayEnvSlice): McpGatewayRuntimeConfig {
  return {
    ...(config.NEXUS_MCP_GATEWAY_SECRET_KEY === undefined
      ? {}
      : { secretKey: config.NEXUS_MCP_GATEWAY_SECRET_KEY }),
    allowLoopback: config.NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK,
  };
}
