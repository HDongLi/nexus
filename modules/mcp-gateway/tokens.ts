import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * BYOA 工程作用域网关令牌签发、SHA-256 摘要、恒时比对与 UTC 分钟窗口工具（2026-12-11 T-0127，设计 §5.1）。
 *
 * - 签发格式：`nxgw_`（5 字符）+ 32 字节随机熵 base64url（43 字符）= 48 字符；
 * - 展示前缀：前 12 位（`nxgw_` + 7 位随机字符），库内仅存 64 位小写十六进制 SHA-256 摘要。
 */

export const MCP_GATEWAY_TOKEN_PREFIX = "nxgw_";
export const MCP_GATEWAY_TOKEN_RANDOM_BYTES = 32;
export const MCP_GATEWAY_TOKEN_DISPLAY_PREFIX_LENGTH = 12;
export const MCP_GATEWAY_TOKEN_MAX_LENGTH = 128;

const VISIBLE_ASCII_RE = /^[\x21-\x7e]{6,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface IssuedMcpGatewayToken {
  readonly token: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
}

/** 签发一枚新的 nxgw_ 工程网关令牌及其 SHA-256 摘要与 12 位展示前缀。 */
export function issueMcpGatewayToken(): IssuedMcpGatewayToken {
  const randomPart = randomBytes(MCP_GATEWAY_TOKEN_RANDOM_BYTES).toString("base64url");
  const token = `${MCP_GATEWAY_TOKEN_PREFIX}${randomPart}`;
  return {
    token,
    tokenHash: hashMcpGatewayToken(token),
    tokenPrefix: token.slice(0, MCP_GATEWAY_TOKEN_DISPLAY_PREFIX_LENGTH),
  };
}

/** 计算令牌的 64 位小写十六进制 SHA-256 摘要。 */
export function hashMcpGatewayToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 校验 nxgw_ 令牌语法：纯可见 ASCII、以 nxgw_ 开头且长度在 6..128 之间。 */
export function isGatewayTokenSyntaxValid(value: string): boolean {
  return (
    value.startsWith(MCP_GATEWAY_TOKEN_PREFIX) &&
    value.length > MCP_GATEWAY_TOKEN_PREFIX.length &&
    value.length <= MCP_GATEWAY_TOKEN_MAX_LENGTH &&
    VISIBLE_ASCII_RE.test(value)
  );
}

/** 从 Authorization 请求头提取 Bearer nxgw_ 令牌；语法不合一律返回 undefined，绝不抛错。 */
export function extractGatewayBearerToken(authorization: string | undefined): string | undefined {
  if (typeof authorization !== "string") return undefined;
  const space = authorization.indexOf(" ");
  if (space <= 0) return undefined;
  const scheme = authorization.slice(0, space);
  if (scheme.toLowerCase() !== "bearer") return undefined;
  const token = authorization.slice(space + 1);
  return isGatewayTokenSyntaxValid(token) ? token : undefined;
}

/** 对两个 64 位十六进制 SHA-256 摘要执行 32 字节恒时比对（防时序侧信道）。 */
export function constantTimeHashEquals(hashA: string, hashB: string): boolean {
  if (!SHA256_HEX_RE.test(hashA) || !SHA256_HEX_RE.test(hashB)) return false;
  const a = Buffer.from(hashA, "hex");
  const b = Buffer.from(hashB, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

/** 当前 UTC 分钟窗口键（YYYY-MM-DDTHH:MM）。 */
export function utcMinuteOf(at: Date): string {
  return at.toISOString().slice(0, 16);
}

/** 距下一 UTC 自然分钟的剩余秒数（至少为 1，用于 429 Retry-After 响应头）。 */
export function secondsUntilNextUtcMinute(at: Date): number {
  return Math.max(1, 60 - at.getUTCSeconds());
}
