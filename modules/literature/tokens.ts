import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { LiteratureSourceTokenRow } from "./schema.ts";

/**
 * R223 外部事件源 nx_lit_ 256 位随机 Bearer 令牌签发、恒时比对与两级限频窗口计算
 * （2026-12-10 T-0120，设计 3A §4.1）：
 * - 格式：nx_lit_（7 字符）+ 32 字节密码学随机熵 base64url（43 字符），共 50 字符；
 * - 存储：仅存 64 位小写十六进制 SHA-256 散列与前 14 位展示前缀；
 * - 零旧版静态 HMAC 三段票兼容：非 nx_lit_ 前缀、含控制/非 ASCII 字符或超长一律拒绝。
 */

export const LITERATURE_TOKEN_PREFIX = "nx_lit_";
export const LITERATURE_TOKEN_RANDOM_BYTES = 32;
export const LITERATURE_TOKEN_DISPLAY_PREFIX_LENGTH = 14;
export const LITERATURE_TOKEN_MAX_LENGTH = 128;

const VISIBLE_ASCII_RE = /^[\x21-\x7e]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface IssuedLiteratureToken {
  token: string;
  tokenHash: string;
  tokenPrefix: string;
}

export function hashLiteratureToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function issueLiteratureToken(): IssuedLiteratureToken {
  const randomPart = randomBytes(LITERATURE_TOKEN_RANDOM_BYTES).toString("base64url");
  const token = `${LITERATURE_TOKEN_PREFIX}${randomPart}`;
  return {
    token,
    tokenHash: hashLiteratureToken(token),
    tokenPrefix: token.slice(0, LITERATURE_TOKEN_DISPLAY_PREFIX_LENGTH),
  };
}

export function isLiteratureTokenSyntaxValid(value: string): boolean {
  return (
    value.length > LITERATURE_TOKEN_PREFIX.length &&
    value.length <= LITERATURE_TOKEN_MAX_LENGTH &&
    value.startsWith(LITERATURE_TOKEN_PREFIX) &&
    !value.includes(".") &&
    VISIBLE_ASCII_RE.test(value)
  );
}

export function extractLiteratureBearerToken(
  authorization: string | undefined,
): string | undefined {
  if (typeof authorization !== "string") return undefined;
  const space = authorization.indexOf(" ");
  if (space <= 0) return undefined;
  const scheme = authorization.slice(0, space);
  if (scheme.toLowerCase() !== "bearer") return undefined;
  const token = authorization.slice(space + 1);
  return isLiteratureTokenSyntaxValid(token) ? token : undefined;
}

export function constantTimeHashEquals(hashA: string, hashB: string): boolean {
  if (!SHA256_HEX_RE.test(hashA) || !SHA256_HEX_RE.test(hashB)) return false;
  const a = Buffer.from(hashA, "hex");
  const b = Buffer.from(hashB, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

export function utcMinuteOf(now: Date): string {
  return now.toISOString().slice(0, 16);
}

export function utcDayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function secondsUntilNextUtcMinute(now: Date): number {
  const nextMinuteMs = (Math.floor(now.getTime() / 60_000) + 1) * 60_000;
  return Math.max(1, Math.ceil((nextMinuteMs - now.getTime()) / 1000));
}

export function secondsUntilNextUtcDay(now: Date): number {
  const nextDayMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1, Math.ceil((nextDayMs - now.getTime()) / 1000));
}

export function usedTodayOf(
  row: Pick<LiteratureSourceTokenRow, "dailyWindow" | "dailyCount">,
  now: Date,
): number {
  return row.dailyWindow === utcDayOf(now) ? row.dailyCount : 0;
}
