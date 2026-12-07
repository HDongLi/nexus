import { createHash } from "node:crypto";
import { NAME_MAX_CODE_POINTS, USERNAME_PATTERN } from "./names.ts";
import type { FaceMode } from "./oidc-schemas.ts";

/**
 * OIDC 与 auth_request 的纯规则函数（规格 PA-08、PA-12、PA-13、PA-18，2026-12-06）。
 * 不碰库、不碰网络，独立导出给单元测试覆盖全部边界分支。
 */

/** OIDC state 至少 24 字节，这里取 32 字节（256 位随机）。 */
const OIDC_STATE_BYTES = 32;
/** PKCE S256 code_verifier 取 48 字节随机 base64url（64 字符，符合 RFC 7636）。 */
const OIDC_VERIFIER_BYTES = 48;
const USERNAME_MAX_LENGTH = 64;
const CONTROL = /\p{Cc}/u;
const CONTROL_GLOBAL = /\p{Cc}/gu;

/** 生成随机 state（明文只用于跳转参数，库里只存 SHA-256，PA-12）。 */
export function newOidcState(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(OIDC_STATE_BYTES));
  return Buffer.from(bytes).toString("base64url");
}

/** 生成 48 字节随机 PKCE code_verifier（PA-12）。 */
export function newCodeVerifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(OIDC_VERIFIER_BYTES));
  return Buffer.from(bytes).toString("base64url");
}

/** 按 RFC 7636 计算 S256 code_challenge：BASE64URL(SHA256(ASCII(code_verifier)))（PA-12）。 */
export function computePkce(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

/** 生效角色推导：仅管理员带 nx_as_user=1 时降为 user，非管理员绝不升权（PA-08）。 */
export function deriveEffectiveRole(
  isAdmin: boolean,
  asUserCookie: string | undefined,
): "user" | "admin" {
  if (!isAdmin) return "user";
  return asUserCookie === "1" ? "user" : "admin";
}

/** 不同部署面的默认回跳落点（PA-13）。 */
export function defaultNextPath(faceMode: FaceMode): string {
  return faceMode === "prod" ? "/apps" : "/";
}

/** 禁止回跳到登录页或回调入口自身，防止重定向死循环（PA-13）。 */
function isSelfAuthPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return (
    lower === "/login" ||
    lower.startsWith("/login/") ||
    lower === "/signin-oidc" ||
    lower.startsWith("/signin-oidc/") ||
    lower === "/api/v1/auth/oidc/callback" ||
    lower === "/api/v1/auth/oidc/signin"
  );
}

/**
 * 校验并清洗登录回跳地址（PA-13）：
 * 只接受同站相对路径；拒收协议相对（//）、反斜杠（\，含 %5c）、编码双斜杠（/%2f）、控制字符，
 * 以及指向 /login 或 /signin-oidc 自身的路径；不合规则一律回落到默认落点。
 */
export function sanitizeNextPath(raw: string | undefined, faceMode: FaceMode): string {
  const fallback = defaultNextPath(faceMode);
  if (raw === undefined || raw.length === 0) return fallback;
  if (CONTROL.test(raw) || raw.includes("\\")) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;
  // 拦截 /%2f、/%5c 等经浏览器或反代归一化后演变为协议相对跳转的绕过（BUG-2026-10-29-63）。
  if (/^\/(?:%2f|%5c)/i.test(raw)) return fallback;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return fallback;
  }
  if (CONTROL.test(decoded) || decoded.includes("\\") || decoded.startsWith("//")) {
    return fallback;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw, "https://nexus.invalid");
  } catch {
    return fallback;
  }
  if (parsed.origin !== "https://nexus.invalid") return fallback;
  if (parsed.pathname.startsWith("//") || isSelfAuthPath(parsed.pathname)) return fallback;
  return raw;
}

/** 将外部候选名清洗为满足 I-34（[A-Za-z0-9_-]{1,64}）的片段；洗不出合法字符返回空串。 */
function cleanUsernameCandidate(raw: string | undefined): string {
  if (raw === undefined) return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (USERNAME_PATTERN.test(trimmed)) return trimmed;
  // 若形如邮箱，先取本地段再清洗，避免整段域名把短用户名撑长。
  const base = trimmed.includes("@") ? (trimmed.split("@")[0] ?? "") : trimmed;
  const cleaned = base
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, USERNAME_MAX_LENGTH);
  return USERNAME_PATTERN.test(cleaned) ? cleaned : "";
}

/**
 * 按 PA-18 从 userinfo 推导初始候选用户名：
 * 优先 preferred_username，回落 name，再回落 sso_<sub 前 8 位>（纯非 ASCII sub 回落 SHA-256 前 8 位）。
 */
export function sanitizeOidcUsername(userinfo: {
  sub: string;
  preferredUsername?: string | undefined;
  name?: string | undefined;
}): string {
  const fromPreferred = cleanUsernameCandidate(userinfo.preferredUsername);
  if (fromPreferred !== "") return fromPreferred;
  const fromName = cleanUsernameCandidate(userinfo.name);
  if (fromName !== "") return fromName;
  const cleanedSub = userinfo.sub.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8);
  if (cleanedSub.length > 0) return `sso_${cleanedSub}`;
  const digest = createHash("sha256").update(userinfo.sub, "utf8").digest("hex").slice(0, 8);
  return `sso_${digest}`;
}

/** 撞名时生成带数字后缀的用户名（-2、-3…），始终不超过 64 字符（PA-18）。 */
export function suffixedUsername(base: string, index: number): string {
  const suffix = `-${String(index)}`;
  const prefix = base.slice(0, Math.max(1, USERNAME_MAX_LENGTH - suffix.length));
  return `${prefix}${suffix}`;
}

/** 从 userinfo 清洗本地显示名（去控制字符、去首尾空白、截断 64 码点），为空回落用户名。 */
export function sanitizeOidcDisplayName(
  userinfo: { name?: string | undefined; preferredUsername?: string | undefined },
  fallbackUsername: string,
): string {
  for (const raw of [userinfo.name, userinfo.preferredUsername]) {
    if (raw === undefined) continue;
    const cleaned = raw.replace(CONTROL_GLOBAL, "").trim();
    if (cleaned.length > 0) {
      return Array.from(cleaned).slice(0, NAME_MAX_CODE_POINTS).join("");
    }
  }
  return fallbackUsername;
}
