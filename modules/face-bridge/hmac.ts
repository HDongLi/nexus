import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  BRIDGE_NODE_ID_PATTERN,
  BRIDGE_NONCE_PATTERN,
  BRIDGE_SIGNATURE_PATTERN,
} from "./schemas.ts";

/**
 * 机间 HMAC-SHA256 规范串签名、常量时间验签与 ±300 秒回放窗口校验（2026-12-10 T-0117，设计 2B §3.2）。
 * 规范串固定为：["v1", METHOD, PATH_WITHOUT_QUERY, TIMESTAMP, NONCE, sha256Hex(rawBodyBytes)].join("\n")。
 */

export const BRIDGE_CLOCK_SKEW_SECONDS = 300;
const TIMESTAMP_PATTERN = /^\d{1,12}$/;

export const BRIDGE_HEADERS = {
  node: "x-nexus-bridge-node",
  timestamp: "x-nexus-bridge-timestamp",
  nonce: "x-nexus-bridge-nonce",
  signature: "x-nexus-bridge-signature",
} as const;

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function generateBridgeNonce(): string {
  return randomBytes(16).toString("hex");
}

export function canonicalBridgeString(input: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
}): string {
  const cleanPath = input.path.split("?")[0] ?? input.path;
  return [
    "v1",
    input.method.toUpperCase(),
    cleanPath,
    input.timestamp,
    input.nonce,
    input.bodySha256,
  ].join("\n");
}

export function computeBridgeHmacHex(secret: string, canonical: string): string {
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}

export function signBridgeRequest(input: {
  nodeId: string;
  secret: string;
  method: string;
  path: string;
  body: string | Uint8Array;
  timestampSeconds?: number | undefined;
  nonce?: string | undefined;
}): Record<string, string> {
  const ts = String(input.timestampSeconds ?? Math.floor(Date.now() / 1000));
  const nonce = input.nonce ?? generateBridgeNonce();
  const bodySha256 = sha256Hex(input.body);
  const canonical = canonicalBridgeString({
    method: input.method,
    path: input.path,
    timestamp: ts,
    nonce,
    bodySha256,
  });
  const sigHex = computeBridgeHmacHex(input.secret, canonical);
  return {
    [BRIDGE_HEADERS.node]: input.nodeId,
    [BRIDGE_HEADERS.timestamp]: ts,
    [BRIDGE_HEADERS.nonce]: nonce,
    [BRIDGE_HEADERS.signature]: `v1=${sigHex}`,
  };
}

export type BridgeHeaderPrecheckResult =
  | {
      ok: true;
      nodeId: string;
      secret: string;
      timestampRaw: string;
      timestampSeconds: number;
      nonce: string;
      signatureHex: string;
      nonceExpiresAt: Date;
    }
  | { ok: false; reason: "signature_invalid" | "signature_expired" };

/**
 * 零读体请求头预检：在读取任何请求体字节之前核验 4 个头存在性、对端节点白名单与 ±300s 时间戳窗口。
 */
export function precheckBridgeHeaders(input: {
  nodeHeader: string | undefined;
  timestampHeader: string | undefined;
  nonceHeader: string | undefined;
  signatureHeader: string | undefined;
  resolveSecret: (nodeId: string) => string | undefined;
  now: Date;
}): BridgeHeaderPrecheckResult {
  const { nodeHeader, timestampHeader, nonceHeader, signatureHeader } = input;
  if (
    nodeHeader === undefined ||
    !BRIDGE_NODE_ID_PATTERN.test(nodeHeader) ||
    timestampHeader === undefined ||
    nonceHeader === undefined ||
    !BRIDGE_NONCE_PATTERN.test(nonceHeader) ||
    signatureHeader === undefined ||
    !BRIDGE_SIGNATURE_PATTERN.test(signatureHeader)
  ) {
    return { ok: false, reason: "signature_invalid" };
  }

  const secret = input.resolveSecret(nodeHeader);
  if (secret === undefined) {
    return { ok: false, reason: "signature_invalid" };
  }

  if (!TIMESTAMP_PATTERN.test(timestampHeader)) {
    return { ok: false, reason: "signature_expired" };
  }
  const ts = Number(timestampHeader);
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSeconds - ts) > BRIDGE_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: "signature_expired" };
  }

  // Nonce 保留至 max(now, ts) + 301s，完整覆盖 ±300s 时钟偏斜窗口内任何可能的延迟重放。
  const nonceExpiresAt = new Date(
    Math.max(input.now.getTime(), ts * 1000) + (BRIDGE_CLOCK_SKEW_SECONDS + 1) * 1000,
  );

  return {
    ok: true,
    nodeId: nodeHeader,
    secret,
    timestampRaw: timestampHeader,
    timestampSeconds: ts,
    nonce: nonceHeader,
    signatureHex: signatureHeader.slice(3),
    nonceExpiresAt,
  };
}

/**
 * 固定 32 字节 crypto.timingSafeEqual 常量时间 HMAC-SHA256 比对。
 */
export function verifyBridgeBodySignature(input: {
  secret: string;
  method: string;
  path: string;
  timestampRaw: string;
  nonce: string;
  rawBody: Uint8Array;
  signatureHex: string;
}): boolean {
  if (!/^[0-9a-f]{64}$/.test(input.signatureHex)) return false;
  const canonical = canonicalBridgeString({
    method: input.method,
    path: input.path,
    timestamp: input.timestampRaw,
    nonce: input.nonce,
    bodySha256: sha256Hex(input.rawBody),
  });
  const expected = createHmac("sha256", input.secret).update(canonical, "utf8").digest();
  const provided = Buffer.from(input.signatureHex, "hex");
  if (expected.byteLength !== 32 || provided.byteLength !== 32) return false;
  return timingSafeEqual(expected, provided);
}
