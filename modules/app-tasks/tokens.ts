import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * 托管应用任务投递令牌工具（AT-05、AT-10、AT-12，设计 P4，2026-12-07）。
 *
 * - 生成：`nx_task_`（8 字符）+ 32 字节密码学随机熵的 base64url（43 字符），共 51 字符。
 * - 存储：数据库仅保存 64 位小写十六进制 SHA-256 散列与前 14 位展示前缀。
 * - 校验：先检查非空、纯可见 ASCII（0x21..0x7e）且长度 ≤ 128（防非 ASCII/Unicode 字符致 500），
 *   再算 SHA-256 并对 32 字节摘要执行 timingSafeEqual 恒时比对。
 */

export const APP_TASK_TOKEN_PREFIX = "nx_task_";
export const APP_TASK_TOKEN_RANDOM_BYTES = 32;
export const APP_TASK_TOKEN_DISPLAY_PREFIX_LENGTH = 14;
export const APP_TASK_TOKEN_MAX_LENGTH = 128;

const VISIBLE_ASCII_RE = /^[\x21-\x7e]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface IssuedAppTaskToken {
  token: string;
  tokenHash: string;
  tokenPrefix: string;
}

/** 签发一枚新的应用投递令牌及其散列与展示前缀。 */
export function issueAppTaskToken(): IssuedAppTaskToken {
  const randomPart = randomBytes(APP_TASK_TOKEN_RANDOM_BYTES).toString("base64url");
  const token = `${APP_TASK_TOKEN_PREFIX}${randomPart}`;
  return {
    token,
    tokenHash: hashAppTaskToken(token),
    tokenPrefix: token.slice(0, APP_TASK_TOKEN_DISPLAY_PREFIX_LENGTH),
  };
}

/** 计算令牌的 64 位小写十六进制 SHA-256 散列。 */
export function hashAppTaskToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 令牌文本是否合规：非空、纯可见 ASCII、长度 ≤ 128。 */
export function isTokenSyntaxValid(value: string): boolean {
  return (
    value.length >= 1 && value.length <= APP_TASK_TOKEN_MAX_LENGTH && VISIBLE_ASCII_RE.test(value)
  );
}

/**
 * 从 Authorization 请求头提取 Bearer 令牌（AT-10）。
 * 缺失、非 Bearer、含空白/控制字符/非 ASCII/Unicode 或过长一律返回 undefined，绝不抛错。
 */
export function extractBearerToken(authorization: string | undefined): string | undefined {
  if (typeof authorization !== "string") return undefined;
  const space = authorization.indexOf(" ");
  if (space <= 0) return undefined;
  const scheme = authorization.slice(0, space);
  if (scheme.toLowerCase() !== "bearer") return undefined;
  const token = authorization.slice(space + 1);
  return isTokenSyntaxValid(token) ? token : undefined;
}

/** 对两个 64 位十六进制 SHA-256 散列做 32 字节恒时比对。 */
export function constantTimeHashEquals(hashA: string, hashB: string): boolean {
  if (!SHA256_HEX_RE.test(hashA) || !SHA256_HEX_RE.test(hashB)) return false;
  const a = Buffer.from(hashA, "hex");
  const b = Buffer.from(hashB, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

/** 写入 queue_tasks.source 的来源标识：满足队列 SOURCE_PATTERN，不含任何密钥或前缀。 */
export function appTaskSource(tokenId: string): string {
  return `app-tasks-${tokenId.toLowerCase()}`;
}
