import http from "node:http";
import https from "node:https";

/**
 * 异步 OIDC 客户端与端点解析（规格 PA-12、PA-16、PA-20、PA-23，2026-12-06）。
 *
 * 出站网络策略沿用 modules/inspection/outbound.ts 的实弹做法：
 * - 用 node:http / node:https 加独立新建的 Agent（keepAlive: false），绝不读 HTTP_PROXY /
 *   HTTPS_PROXY / NODE_USE_ENV_PROXY，防止内网回环被环境代理劫持（B-049）；
 * - 单次超时 15 秒，响应体限 1 MiB；
 * - 携带浏览器形态 User-Agent，绕过前置 WAF 对默认脚本 UA 的 403 拦截（PA-16）；
 * - OIDC_RELAY_BASE 仅罩后端到后端的发现/换票/userinfo 请求，浏览器跳转 authorize 与 end_session
 *   恒保持真 OIDC_ISSUER（PA-12、PA-20，BUG-2026-11-09-120）；
 * - 抛出的错误绝不含 clientSecret、codeVerifier、access_token、id_token 原文（PA-23）。
 */

export const OIDC_HTTP_TIMEOUT_MS = 15_000;
export const OIDC_DISCOVERY_TTL_MS = 60 * 60 * 1000;
const OIDC_MAX_RESPONSE_BYTES = 1024 * 1024;

export const OIDC_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface OidcEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  endSessionEndpoint: string;
}

export interface OidcRuntimeConfig {
  /** 规范化后的发行者基址（无末尾斜杠）。 */
  issuer: string;
  clientId: string;
  /** 仅驻留内存，绝不写库、事件、日志或 HTTP 响应（PA-23）。 */
  clientSecret: string;
  providerName: string;
  scopes: string;
  /** 完整回调地址：`${redirectBase}${redirectPath}`。 */
  redirectUri: string;
  /** 可选后端出站反代基址（无末尾斜杠），仅作用于服务端出站请求。 */
  relayBase?: string | undefined;
  /** 显式开启时仅对非管理员无绑定本地账号自动认领（PA-18）。 */
  autoClaimNonAdmin: boolean;
  /** 可选显式回落端点覆盖（PA-16）。 */
  endpoints?: Partial<OidcEndpoints> | undefined;
}

export interface OidcTokenResult {
  accessToken: string;
}

export interface OidcUserInfo {
  sub: string;
  preferredUsername?: string | undefined;
  name?: string | undefined;
}

export interface OidcHttpClient {
  resolveEndpoints(config: OidcRuntimeConfig): Promise<OidcEndpoints>;
  exchangeCode(input: {
    config: OidcRuntimeConfig;
    tokenEndpoint: string;
    code: string;
    codeVerifier: string;
  }): Promise<OidcTokenResult>;
  fetchUserInfo(input: {
    config: OidcRuntimeConfig;
    userinfoEndpoint: string;
    accessToken: string;
  }): Promise<OidcUserInfo>;
}

export interface OidcRawRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string | undefined;
  timeoutMs: number;
}

export interface OidcRawReply {
  status: number;
  json: unknown;
}

export type OidcTransport = (request: OidcRawRequest) => Promise<OidcRawReply>;

export interface DiscoveryDocument {
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  userinfo_endpoint?: unknown;
  end_session_endpoint?: unknown;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function validHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 探测失败时的标准 OpenIddict 回落路径（PA-16）。 */
export function defaultEndpointsFor(issuer: string): OidcEndpoints {
  const base = trimTrailingSlash(issuer);
  return {
    authorizationEndpoint: `${base}/connect/authorize`,
    tokenEndpoint: `${base}/connect/token`,
    userinfoEndpoint: `${base}/connect/userinfo`,
    endSessionEndpoint: `${base}/connect/logout`,
  };
}

/**
 * 仅对后端到后端的端点套用中继基址（PA-16）：
 * - 若端点以 issuer 为前缀，保留相对后缀拼在 relayBase 之后；
 * - 否则将端点的 origin 替换为 relayBase，保留 pathname + search。
 */
export function rewriteViaRelay(
  endpointUrl: string,
  issuer: string,
  relayBase: string | undefined,
): string {
  if (relayBase === undefined || relayBase === "") return endpointUrl;
  const cleanIssuer = trimTrailingSlash(issuer);
  const cleanRelay = trimTrailingSlash(relayBase);
  if (endpointUrl.startsWith(`${cleanIssuer}/`) || endpointUrl === cleanIssuer) {
    return `${cleanRelay}${endpointUrl.slice(cleanIssuer.length)}`;
  }
  const parsed = new URL(endpointUrl);
  return `${cleanRelay}${parsed.pathname}${parsed.search}`;
}

/** 确保浏览器端端点恒落真 OIDC_ISSUER：即便经中继拉回的发现文档误填了中继基址，也强制还原为真 issuer（PA-12、PA-20）。 */
function ensureIssuerOrigin(
  endpointUrl: string,
  issuer: string,
  relayBase: string | undefined,
): string {
  if (relayBase === undefined || relayBase === "") return endpointUrl;
  const cleanRelay = trimTrailingSlash(relayBase);
  const cleanIssuer = trimTrailingSlash(issuer);
  if (endpointUrl.startsWith(`${cleanRelay}/`) || endpointUrl === cleanRelay) {
    return `${cleanIssuer}${endpointUrl.slice(cleanRelay.length)}`;
  }
  return endpointUrl;
}

/**
 * 结合发现文档、显式覆盖与默认路径产出四条端点：
 * 浏览器直连的 authorizationEndpoint 与 endSessionEndpoint 绝不改写为 relayBase（PA-12、PA-20）；
 * 服务端调用的 tokenEndpoint 与 userinfoEndpoint 在配了 relayBase 时走中继（PA-16）。
 */
export function resolveEndpointsFromDiscovery(
  config: Pick<OidcRuntimeConfig, "issuer" | "relayBase" | "endpoints">,
  discovery?: DiscoveryDocument | undefined,
): OidcEndpoints {
  const defaults = defaultEndpointsFor(config.issuer);
  const explicit = config.endpoints;
  const rawAuthorize =
    validHttpUrl(discovery?.authorization_endpoint) ??
    validHttpUrl(explicit?.authorizationEndpoint) ??
    defaults.authorizationEndpoint;
  const rawEndSession =
    validHttpUrl(discovery?.end_session_endpoint) ??
    validHttpUrl(explicit?.endSessionEndpoint) ??
    defaults.endSessionEndpoint;
  const rawToken =
    validHttpUrl(discovery?.token_endpoint) ??
    validHttpUrl(explicit?.tokenEndpoint) ??
    defaults.tokenEndpoint;
  const rawUserinfo =
    validHttpUrl(discovery?.userinfo_endpoint) ??
    validHttpUrl(explicit?.userinfoEndpoint) ??
    defaults.userinfoEndpoint;
  return {
    authorizationEndpoint: ensureIssuerOrigin(rawAuthorize, config.issuer, config.relayBase),
    endSessionEndpoint: ensureIssuerOrigin(rawEndSession, config.issuer, config.relayBase),
    tokenEndpoint: rewriteViaRelay(rawToken, config.issuer, config.relayBase),
    userinfoEndpoint: rewriteViaRelay(rawUserinfo, config.issuer, config.relayBase),
  };
}

/** 直连异步出站请求：独立 Agent、禁系统代理、15 秒超时、限体 1 MiB（PA-16）。 */
export function directOidcTransport(request: OidcRawRequest): Promise<OidcRawReply> {
  return new Promise<OidcRawReply>((resolve, reject) => {
    const target = new URL(request.url);
    const transport = target.protocol === "https:" ? https : http;
    const agent = new transport.Agent({ keepAlive: false });
    let settled = false;
    let timedOut = false;

    const headers: Record<string, string> = { ...request.headers };
    if (request.body !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(request.body, "utf8"));
    }

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      agent.destroy();
      cb();
    };

    const req = transport.request(target, { method: request.method, headers, agent }, (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= OIDC_MAX_RESPONSE_BYTES) {
          chunks.push(chunk);
          return;
        }
        res.destroy();
        finish(() => reject(new Error(`OIDC 响应体超过上限（status=${String(status)}）`)));
      });
      res.on("error", (err) => {
        finish(() => reject(timedOut ? new Error("OIDC 请求超时") : err));
      });
      res.on("end", () => {
        finish(() => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status, json });
        });
      });
    });

    req.on("error", (err) => {
      finish(() => reject(timedOut ? new Error("OIDC 请求超时") : err));
    });

    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(new Error("OIDC 请求超时"));
    }, request.timeoutMs);
    timer.unref();

    req.end(request.body);
  });
}

function upstreamErrorCode(json: unknown): string {
  if (typeof json !== "object" || json === null) return "";
  const err = (json as { error?: unknown }).error;
  return typeof err === "string" && err.length > 0 ? ` (${err.slice(0, 64)})` : "";
}

export interface CreateOidcHttpClientOptions {
  transport?: OidcTransport | undefined;
  now?: (() => Date) | undefined;
  timeoutMs?: number | undefined;
}

/** 创建带 1 小时发现缓存的异步 OIDC 客户端（PA-16）。 */
export function createOidcHttpClient(options: CreateOidcHttpClientOptions = {}): OidcHttpClient {
  const transport = options.transport ?? directOidcTransport;
  const now = options.now ?? ((): Date => new Date());
  const timeoutMs = options.timeoutMs ?? OIDC_HTTP_TIMEOUT_MS;
  const cache = new Map<string, { endpoints: OidcEndpoints; expiresAt: number }>();

  return {
    async resolveEndpoints(config) {
      const cacheKey = `${trimTrailingSlash(config.issuer)}|${trimTrailingSlash(config.relayBase ?? "")}`;
      const currentMs = now().getTime();
      const cached = cache.get(cacheKey);
      if (cached !== undefined && cached.expiresAt > currentMs) {
        return cached.endpoints;
      }
      const discoveryBase = trimTrailingSlash(config.relayBase ?? config.issuer);
      const discoveryUrl = `${discoveryBase}/.well-known/openid-configuration`;
      try {
        const reply = await transport({
          url: discoveryUrl,
          method: "GET",
          headers: { accept: "application/json", "user-agent": OIDC_USER_AGENT },
          timeoutMs,
        });
        if (
          reply.status >= 200 &&
          reply.status < 300 &&
          typeof reply.json === "object" &&
          reply.json !== null
        ) {
          const endpoints = resolveEndpointsFromDiscovery(config, reply.json as DiscoveryDocument);
          cache.set(cacheKey, { endpoints, expiresAt: currentMs + OIDC_DISCOVERY_TTL_MS });
          return endpoints;
        }
      } catch {
        // 发现探测失败自动回落显式配置或 OpenIddict 缺省端点（PA-16）。
      }
      return resolveEndpointsFromDiscovery(config, undefined);
    },

    async exchangeCode({ config, tokenEndpoint, code, codeVerifier }) {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code_verifier: codeVerifier,
      }).toString();
      const reply = await transport({
        url: tokenEndpoint,
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "user-agent": OIDC_USER_AGENT,
        },
        body: form,
        timeoutMs,
      });
      if (reply.status < 200 || reply.status >= 300) {
        throw new Error(
          `OIDC token 端点返回 HTTP ${String(reply.status)}${upstreamErrorCode(reply.json)}`,
        );
      }
      if (typeof reply.json !== "object" || reply.json === null) {
        throw new Error("OIDC token 端点未返回合法 JSON");
      }
      const accessToken = (reply.json as { access_token?: unknown }).access_token;
      if (typeof accessToken !== "string" || accessToken.trim() === "") {
        throw new Error("OIDC token 响应缺少 access_token");
      }
      return { accessToken };
    },

    async fetchUserInfo({ userinfoEndpoint, accessToken }) {
      const reply = await transport({
        url: userinfoEndpoint,
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
          "user-agent": OIDC_USER_AGENT,
        },
        timeoutMs,
      });
      if (reply.status < 200 || reply.status >= 300) {
        throw new Error(
          `OIDC userinfo 端点返回 HTTP ${String(reply.status)}${upstreamErrorCode(reply.json)}`,
        );
      }
      if (typeof reply.json !== "object" || reply.json === null) {
        throw new Error("OIDC userinfo 端点未返回合法 JSON");
      }
      const record = reply.json as Record<string, unknown>;
      const sub = typeof record.sub === "string" ? record.sub.trim() : "";
      if (sub === "") {
        throw new Error("OIDC userinfo 响应缺少 sub");
      }
      const preferredUsername =
        typeof record.preferred_username === "string" ? record.preferred_username : undefined;
      const name = typeof record.name === "string" ? record.name : undefined;
      return { sub, preferredUsername, name };
    },
  };
}
