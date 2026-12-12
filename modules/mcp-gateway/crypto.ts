import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * 服务端代持上游认证密钥 AES-256-GCM 加解密与零明文脱敏掩码（2026-12-11 T-0127，设计 §3.2）。
 *
 * - 密钥派生：由 NEXUS_MCP_GATEWAY_SECRET_KEY 经 SHA-256 派生 32 字节对称密钥；
 * - 密文格式：`v1:<iv_b64url>:<authTag_b64url>:<ciphertext_b64url>`（12 字节随机 IV，16 字节认证标签）；
 * - 任何读取与写入接口绝不回传明文或密文，仅输出 `hasSecret: boolean` 与 `secretMask`。
 */

export const DEFAULT_DEV_SECRET_SEED = "nexus-mcp-gateway-local-dev-key-seed-v1";

const CIPHER_ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const VERSION_PREFIX = "v1";

/** 由原始密钥文本派生固定 32 字节 AES-256 密钥。 */
export function deriveGatewayCipherKey(rawSecretKey: string | undefined): Buffer {
  const effective =
    rawSecretKey !== undefined && rawSecretKey.trim() !== ""
      ? rawSecretKey
      : DEFAULT_DEV_SECRET_SEED;
  return createHash("sha256").update(effective, "utf8").digest();
}

/** 计算脱敏展示掩码：码点数 >= 10 保留末 4 码点（••••xxxx），否则回固定 ••••••；空串回空串。 */
export function maskSecretValue(secret: string): string {
  if (secret === "") return "";
  const chars = [...secret];
  if (chars.length >= 10) {
    return `••••${chars.slice(-4).join("")}`;
  }
  return "••••••";
}

/** 使用 AES-256-GCM 加密上游认证密钥，每次生成独立 12 字节密码学随机 IV。 */
export function encryptUpstreamSecret(plaintext: string, key: Buffer): string {
  if (plaintext === "") return "";
  if (key.length !== 32) {
    throw new Error("AES-256-GCM 密钥长度必须为 32 字节");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER_ALGO, key, iv, { authTagLength: AUTH_TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    VERSION_PREFIX,
    iv.toString("base64url"),
    authTag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

/** 在发起上游转发前一刻于内存中解密代持密钥；标签篡改或密钥不匹配时直接抛错拒绝。 */
export function decryptUpstreamSecret(cipherText: string, key: Buffer): string {
  if (cipherText === "") return "";
  if (key.length !== 32) {
    throw new Error("AES-256-GCM 密钥长度必须为 32 字节");
  }
  const parts = cipherText.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error("代持密钥密文格式不受支持");
  }
  const iv = Buffer.from(parts[1] ?? "", "base64url");
  const authTag = Buffer.from(parts[2] ?? "", "base64url");
  const payload = Buffer.from(parts[3] ?? "", "base64url");
  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error("代持密钥密文参数长度损坏");
  }
  const decipher = createDecipheriv(CIPHER_ALGO, key, iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(payload), decipher.final()]).toString("utf8");
}

/**
 * 构造注入上游请求的认证头键值对（设计 §3.2）：
 * - 当头名为 Authorization（大小写不敏感）且明文不以 Bearer / Basic 开头时自动补 `Bearer ` 前缀；
 * - 其余自定义认证头（如 X-API-Key）按原值注入。
 */
export function formatUpstreamAuthHeader(
  authHeaderName: string,
  decryptedSecret: string,
): { headerName: string; headerValue: string } | undefined {
  if (decryptedSecret === "") return undefined;
  const headerName = authHeaderName.trim() === "" ? "Authorization" : authHeaderName.trim();
  const isAuthHeader = headerName.toLowerCase() === "authorization";
  const hasScheme = /^(?:bearer|basic)\s+/i.test(decryptedSecret);
  const headerValue = isAuthHeader && !hasScheme ? `Bearer ${decryptedSecret}` : decryptedSecret;
  return { headerName, headerValue };
}
