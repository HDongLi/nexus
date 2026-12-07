import type { IncomingHttpHeaders } from "node:http";

/**
 * 同源反向代理路径规范化、防穿越/SSRF、Cookie 剥离与出站头消毒纯函数（PR-12、PR-13、PR-14，2026-12-07）。
 * 零 IO，全部可由单元测试表驱动覆盖。
 */

export const PREVIEW_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_INBOUND_IDENTITY = new Set([
  "host",
  "x-nexus-user",
  "x-nexus-role",
  "x-nexus-preview",
  "x-forwarded-prefix",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-request-id",
]);

const UNSAFE_ENCODED_OR_SLASH = /[\r\n\\]|%(?:00|0d|0a|5c)/iu;

function hasHeaderCtl(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function hasUnsafeRawPath(value: string): boolean {
  return value.includes("\0") || UNSAFE_ENCODED_OR_SLASH.test(value);
}

export type ParsedPreviewTarget =
  | {
      kind: "ok";
      slug: string;
      needsTrailingSlash: boolean;
      upstreamPath: string;
      rawQuery: string;
    }
  | { kind: "not_found" }
  | { kind: "invalid" };

/** 提取原始 URL 的路径和查询段，绝不经过 new URL() 以免 .. 被提前折叠绕过检查。 */
function splitRawPathAndQuery(rawUrl: string): { rawPath: string; rawQuery: string } | undefined {
  let target = rawUrl;
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.exec(target);
  if (scheme !== null) {
    const slashIdx = target.indexOf("/", scheme[0].length);
    target = slashIdx < 0 ? "/" : target.slice(slashIdx);
  }
  const hashIdx = target.indexOf("#");
  if (hashIdx >= 0) target = target.slice(0, hashIdx);
  const queryIdx = target.indexOf("?");
  const rawPath = queryIdx >= 0 ? target.slice(0, queryIdx) : target;
  const rawQuery = queryIdx >= 0 ? target.slice(queryIdx) : "";
  if (!rawPath.startsWith("/")) return undefined;
  return { rawPath, rawQuery };
}

/**
 * 解析并校验 `/preview/{slug}` 或 `/preview/{slug}/*`（PR-12）：
 * 拒绝 .. / %2e%2e 穿越段、NUL/CR/LF/反斜杠、协议相对 // 前缀与非法 slug。
 */
export function parsePreviewProxyTarget(rawUrl: string): ParsedPreviewTarget {
  const split = splitRawPathAndQuery(rawUrl);
  if (split === undefined) return { kind: "invalid" };
  const { rawPath, rawQuery } = split;
  if (hasUnsafeRawPath(rawPath) || hasHeaderCtl(rawQuery)) {
    return { kind: "invalid" };
  }
  if (rawPath === "/preview" || rawPath === "/preview/") return { kind: "not_found" };
  if (!rawPath.startsWith("/preview/")) return { kind: "not_found" };

  const afterPrefix = rawPath.slice("/preview/".length);
  const nextSlash = afterPrefix.indexOf("/");
  const slug = nextSlash < 0 ? afterPrefix : afterPrefix.slice(0, nextSlash);
  if (!PREVIEW_SLUG_PATTERN.test(slug)) return { kind: "invalid" };

  if (nextSlash < 0) {
    return {
      kind: "ok",
      slug,
      needsTrailingSlash: true,
      upstreamPath: `/${rawQuery}`,
      rawQuery,
    };
  }

  const rest = afterPrefix.slice(nextSlash);
  // 拒绝协议相对路径（如 /preview/app//evil.example）或含任意 .. 穿越段。
  if (rest.startsWith("//")) return { kind: "invalid" };
  const segments = rest.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "..") return { kind: "invalid" };
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return { kind: "invalid" };
    }
    if (
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasHeaderCtl(decoded)
    ) {
      return { kind: "invalid" };
    }
  }
  if (segments[0] === "" && segments.length > 1) return { kind: "invalid" };

  return {
    kind: "ok",
    slug,
    needsTrailingSlash: false,
    upstreamPath: `${rest}${rawQuery}`,
    rawQuery,
  };
}

/** 从入站 Cookie 头提取指定名称的 Cookie 值。 */
export function extractCookieValue(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === cookieName) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** 从入站 Cookie 头彻底剥离平台会话 Cookie，保留其余预览应用自有 Cookie（PR-13）。 */
export function stripSessionCookie(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    const name = eq < 0 ? trimmed : trimmed.slice(0, eq).trim();
    if (name === cookieName) continue;
    kept.push(trimmed);
  }
  return kept.length === 0 ? undefined : kept.join("; ");
}

function connectionHeaderTokens(value: string | string[] | undefined): Set<string> {
  const extra = new Set<string>();
  const raw = Array.isArray(value) ? value.join(",") : (value ?? "");
  for (const token of raw.split(",")) {
    const name = token.trim().toLowerCase();
    if (name !== "") extra.add(name);
  }
  return extra;
}

export interface InboundProxyHeaderInput {
  headers: Headers;
  slug: string;
  port: number;
  sessionCookieName: string;
  user: { username: string; isAdmin: boolean };
  protocol: "http" | "https";
  originalHost: string | undefined;
  requestId: string;
}

/** 构造发往 127.0.0.1:<port> 的净化入站 HTTP 头（PR-13）。 */
export function buildUpstreamHttpHeaders(input: InboundProxyHeaderInput): Record<string, string> {
  const out: Record<string, string> = {};
  const dynamicHop = connectionHeaderTokens(input.headers.get("connection") ?? undefined);
  for (const [rawName, value] of input.headers.entries()) {
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP.has(name) || dynamicHop.has(name) || STRIPPED_INBOUND_IDENTITY.has(name)) {
      continue;
    }
    if (name === "cookie") {
      const stripped = stripSessionCookie(value, input.sessionCookieName);
      if (stripped !== undefined) out.cookie = stripped;
      continue;
    }
    if (hasHeaderCtl(value)) continue;
    out[name] = value;
  }
  out.host = `127.0.0.1:${String(input.port)}`;
  out["x-nexus-user"] = input.user.username;
  out["x-nexus-role"] = input.user.isAdmin ? "admin" : "user";
  out["x-nexus-preview"] = "1";
  out["x-forwarded-prefix"] = `/preview/${input.slug}`;
  out["x-forwarded-proto"] = input.protocol;
  if (input.originalHost !== undefined && !hasHeaderCtl(input.originalHost)) {
    out["x-forwarded-host"] = input.originalHost;
  }
  out["x-request-id"] = input.requestId;
  return out;
}

export interface UpstreamWsRequestInput {
  rawHeaders: readonly string[];
  upstreamPath: string;
  slug: string;
  port: number;
  sessionCookieName: string;
  user: { username: string; isAdmin: boolean };
  protocol: "http" | "https";
  originalHost: string | undefined;
}

/** 重拼发往本机预览上游的净化 HTTP/1.1 WebSocket 升级请求头（PR-13、PR-14）。 */
export function buildUpstreamWsRequest(input: UpstreamWsRequestInput): string {
  const lines: string[] = [`GET ${input.upstreamPath} HTTP/1.1`];
  for (let i = 0; i + 1 < input.rawHeaders.length; i += 2) {
    const rawName = input.rawHeaders[i] ?? "";
    const rawValue = input.rawHeaders[i + 1] ?? "";
    const lower = rawName.toLowerCase();
    if (STRIPPED_INBOUND_IDENTITY.has(lower) || lower === "expect") continue;
    if (hasHeaderCtl(rawName) || hasHeaderCtl(rawValue)) continue;
    if (lower === "cookie") {
      const stripped = stripSessionCookie(rawValue, input.sessionCookieName);
      if (stripped !== undefined) lines.push(`Cookie: ${stripped}`);
      continue;
    }
    lines.push(`${rawName}: ${rawValue}`);
  }
  lines.push(`Host: 127.0.0.1:${String(input.port)}`);
  lines.push(`X-Nexus-User: ${input.user.username}`);
  lines.push(`X-Nexus-Role: ${input.user.isAdmin ? "admin" : "user"}`);
  lines.push("X-Nexus-Preview: 1");
  lines.push(`X-Forwarded-Prefix: /preview/${input.slug}`);
  lines.push(`X-Forwarded-Proto: ${input.protocol}`);
  if (input.originalHost !== undefined && !hasHeaderCtl(input.originalHost)) {
    lines.push(`X-Forwarded-Host: ${input.originalHost}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** 改写上游单条 Set-Cookie：拦截平台 SESSION_COOKIE，其余限定 Path 至 /preview/<slug>/（PR-13）。 */
export function rewriteSetCookieHeader(
  rawCookie: string,
  slug: string,
  sessionCookieName: string,
): string | undefined {
  const parts = rawCookie.split(";").map((part) => part.trim());
  const first = parts[0] ?? "";
  const eq = first.indexOf("=");
  if (eq <= 0) return undefined;
  const cookieName = first.slice(0, eq).trim();
  if (cookieName === "" || cookieName === sessionCookieName) return undefined;

  const prefix = `/preview/${slug}/`;
  const attrs: string[] = [];
  let hasScopedPath = false;
  for (const attr of parts.slice(1)) {
    if (attr === "") continue;
    const attrEq = attr.indexOf("=");
    const attrName = (attrEq < 0 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
    if (attrName === "domain") continue;
    if (attrName === "path") {
      const val = attrEq < 0 ? "" : attr.slice(attrEq + 1).trim();
      if (val.startsWith(prefix)) {
        attrs.push(`Path=${val}`);
        hasScopedPath = true;
      } else {
        attrs.push(`Path=${prefix}`);
        hasScopedPath = true;
      }
      continue;
    }
    attrs.push(attr);
  }
  if (!hasScopedPath) attrs.push(`Path=${prefix}`);
  return [first, ...attrs].join("; ");
}

/** 改写上游 Location 头，补齐 /preview/<slug> 前缀并消除内部回环端口泄露（PR-04、PR-13）。 */
export function rewriteLocationHeader(location: string, slug: string, port: number): string {
  const basePrefix = `/preview/${slug}`;
  const trimmed = location.trim();
  if (trimmed === "") return location;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    if (trimmed === basePrefix) return `${basePrefix}/`;
    if (trimmed.startsWith(`${basePrefix}/`)) return trimmed;
    return `${basePrefix}${trimmed}`;
  }
  const loopbackHosts = [`http://127.0.0.1:${String(port)}`, `http://localhost:${String(port)}`];
  for (const origin of loopbackHosts) {
    if (trimmed === origin) return `${basePrefix}/`;
    if (trimmed.startsWith(`${origin}/`) || trimmed.startsWith(`${origin}?`)) {
      const suffix = trimmed.slice(origin.length);
      if (suffix.startsWith(`${basePrefix}/`)) return suffix;
      if (suffix === basePrefix) return `${basePrefix}/`;
      return suffix.startsWith("/") ? `${basePrefix}${suffix}` : `${basePrefix}/${suffix}`;
    }
  }
  return location;
}

/** 消毒上游 HTTP 响应头：剥离 hop-by-hop、改写 Set-Cookie 与 Location、强制附加安全响应头（PR-13）。 */
export function sanitizeUpstreamResponseHeaders(
  rawHeaders: IncomingHttpHeaders,
  slug: string,
  port: number,
  sessionCookieName: string,
): Headers {
  const headers = new Headers();
  const dynamicHop = connectionHeaderTokens(rawHeaders.connection);
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === undefined) continue;
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP.has(name) || dynamicHop.has(name)) continue;
    if (name === "set-cookie") {
      const list = Array.isArray(rawValue) ? rawValue : [rawValue];
      for (const item of list) {
        const rewritten = rewriteSetCookieHeader(item, slug, sessionCookieName);
        if (rewritten !== undefined) headers.append("set-cookie", rewritten);
      }
      continue;
    }
    if (name === "location") {
      const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
      if (value !== undefined) {
        headers.set("location", rewriteLocationHeader(value, slug, port));
      }
      continue;
    }
    if (Array.isArray(rawValue)) {
      for (const item of rawValue) headers.append(name, item);
    } else {
      headers.set(name, rawValue);
    }
  }
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "SAMEORIGIN");
  return headers;
}
