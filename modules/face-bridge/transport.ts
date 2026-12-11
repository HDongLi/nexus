import http from "node:http";
import https from "node:https";
import { signBridgeRequest } from "./hmac.ts";

/**
 * 防 SSRF 静态对端 URL 校验与纯净免代理直连出站客户端（2026-12-10 T-0117，设计 2B §3.3）：
 * 1. 目标主机与端口 100% 取自启动期冻结配置，零用户输入拼接；
 * 2. 拦截内嵌凭据、查询串、片段、0.0.0.0 与云元数据链路本地网段（169.254.0.0/16、fe80::/10）；
 * 3. 基于 node:http / node:https 独立 Agent({ keepAlive: false })，不受 HTTP_PROXY 劫持；
 * 4. 单次请求硬超时 10s、响应上限 256 KiB、0 重定向跟随（收到 3xx 一律按失败处理）。
 */

export const BRIDGE_HTTP_TIMEOUT_MS = 10_000;
export const BRIDGE_MAX_BODY_BYTES = 256 * 1024;

const INTERNAL_HOST_SUFFIXES = [
  ".internal",
  ".local",
  ".lan",
  ".corp",
  ".intranet",
  ".svc.cluster.local",
] as const;

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1).toLowerCase()
    : hostname.toLowerCase();
}

function isLoopbackOrInternalHost(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname);
  if (bare === "127.0.0.1" || bare === "::1" || bare === "localhost") return true;
  if (bare.startsWith("127.")) return true;
  if (bare === "metadata.google.internal") return false;
  return INTERNAL_HOST_SUFFIXES.some((suffix) => bare.endsWith(suffix));
}

function isForbiddenSsrfHost(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname);
  if (
    bare === "" ||
    bare === "0.0.0.0" ||
    bare === "::" ||
    bare === "0:0:0:0:0:0:0:0" ||
    bare === "metadata.google.internal"
  ) {
    return true;
  }
  // IPv4 链路本地 / 云厂商元数据网段 169.254.0.0/16（含十进制整数与 IPv6 映射 ::ffff:169.254.* / ::ffff:a9fe:*）
  if (
    bare.startsWith("169.254.") ||
    bare.startsWith("::ffff:169.254.") ||
    bare.startsWith("::ffff:a9fe:")
  ) {
    return true;
  }
  // IPv6 链路本地网段 fe80::/10（前 10 bit 为 1111111010 → fe80..febf）
  if (/^fe[89ab][0-9a-f]:/i.test(bare) || bare === "fe80::") {
    return true;
  }
  return false;
}

export interface ValidateBridgeUrlOptions {
  requireHttpsUnlessInternal?: boolean | undefined;
  /** 为真时要求纯 origin（无非根路径），用于浏览器单点换票目标 BRIDGE_DEV_PUBLIC_ORIGIN。 */
  originOnly?: boolean | undefined;
}

export function validateBridgePeerUrl(
  rawUrl: string,
  options: ValidateBridgeUrlOptions = {},
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("不是合法的 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("协议只能是 http 或 https");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("不能携带内嵌账号或口令");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error("不能携带查询串或片段");
  }
  if (options.originOnly && parsed.pathname !== "/") {
    throw new Error("只能是纯 Origin，不能带路径");
  }
  if (isForbiddenSsrfHost(parsed.hostname)) {
    throw new Error("严禁指向链路本地元数据网段或未指定地址");
  }
  if (
    options.requireHttpsUnlessInternal === true &&
    parsed.protocol !== "https:" &&
    !isLoopbackOrInternalHost(parsed.hostname)
  ) {
    throw new Error("生产环境（NODE_ENV=production）非回环/非内网对端必须使用 https");
  }
  return options.originOnly ? parsed.origin : parsed.href.replace(/\/+$/, "");
}

export type BridgeM2mEndpointPath =
  | "/api/v1/bridge/m2m/roster"
  | "/api/v1/bridge/m2m/tickets"
  | "/api/v1/bridge/m2m/feedback"
  | "/api/v1/bridge/m2m/feedback-updates"
  | "/api/v1/bridge/m2m/ai-gateway-telemetry"
  | "/api/v1/bridge/m2m/ai-gateway-routes";

export interface BridgeOutboundRequest {
  baseUrl: string;
  endpointPath: BridgeM2mEndpointPath;
  senderNodeId: string;
  sharedSecret: string;
  body: unknown;
  now?: (() => Date) | undefined;
  timeoutMs?: number | undefined;
  maxResponseBytes?: number | undefined;
}

export interface BridgeOutboundReply {
  status: number;
  json: unknown;
}

export type BridgeTransport = (req: BridgeOutboundRequest) => Promise<BridgeOutboundReply>;

export function directBridgeTransport(req: BridgeOutboundRequest): Promise<BridgeOutboundReply> {
  return new Promise<BridgeOutboundReply>((resolve, reject) => {
    let cleanBase: string;
    try {
      cleanBase = validateBridgePeerUrl(req.baseUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const baseParsed = new URL(cleanBase);
    const basePrefix = baseParsed.pathname === "/" ? "" : baseParsed.pathname.replace(/\/+$/, "");
    const fullPath = `${basePrefix}${req.endpointPath}`;
    const target = new URL(`${baseParsed.origin}${fullPath}`);

    const rawBody = Buffer.from(JSON.stringify(req.body), "utf8");
    const maxBytes = req.maxResponseBytes ?? BRIDGE_MAX_BODY_BYTES;
    if (rawBody.byteLength > maxBytes) {
      reject(new Error(`跨面出站载荷超过 ${String(maxBytes)} 字节上限`));
      return;
    }

    const nowSeconds = Math.floor((req.now?.() ?? new Date()).getTime() / 1000);
    const signedHeaders = signBridgeRequest({
      nodeId: req.senderNodeId,
      secret: req.sharedSecret,
      method: "POST",
      path: target.pathname,
      body: rawBody,
      timestampSeconds: nowSeconds,
    });

    const transport = target.protocol === "https:" ? https : http;
    const agent = new transport.Agent({ keepAlive: false });
    const timeoutMs = req.timeoutMs ?? BRIDGE_HTTP_TIMEOUT_MS;
    let settled = false;
    let timedOut = false;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      agent.destroy();
      cb();
    };

    const httpReq = transport.request(
      target,
      {
        method: "POST",
        agent,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "content-length": String(rawBody.byteLength),
          ...signedHeaders,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // 零重定向跟随：收到任何 3xx 一律按失败拒绝，杜绝重定向型 SSRF。
        if (status >= 300 && status < 400) {
          res.destroy();
          finish(() => reject(new Error(`拒绝跨面对端重定向响应（HTTP ${String(status)}）`)));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= maxBytes) {
            chunks.push(chunk);
            return;
          }
          res.destroy();
          finish(() => reject(new Error(`跨面对端响应体超过 ${String(maxBytes)} 字节上限`)));
        });
        res.on("error", (err) => {
          finish(() => reject(timedOut ? new Error("跨面对端请求超时") : err));
        });
        res.on("end", () => {
          finish(() => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: unknown;
            try {
              json = text === "" ? undefined : (JSON.parse(text) as unknown);
            } catch {
              json = undefined;
            }
            resolve({ status, json });
          });
        });
      },
    );

    httpReq.on("error", (err) => {
      finish(() => reject(timedOut ? new Error("跨面对端请求超时") : err));
    });

    const timer = setTimeout(() => {
      timedOut = true;
      httpReq.destroy(new Error("跨面对端请求超时"));
    }, timeoutMs);
    timer.unref();

    httpReq.end(rawBody);
  });
}
