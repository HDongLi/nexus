import { createHash, randomBytes } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import type { OpenhandsRuntimeConfig } from "./shared.ts";

/**
 * 常驻 OpenHands Agent Server 本机回环免代理底层 HTTP / RFC 6455 WS 传输层（2026-12-10 T-0113 设计 1A §2.2）：
 * - 100% 原生 node:http + node:net 直连本机回环，免疫 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY，零第三方依赖；
 * - 每会话独立 http.Agent，会话退出及平台 shutdown 时显式 agent.destroy() 杜绝回环句柄滞留。
 */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const DEFAULT_OPENHANDS_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_OPENHANDS_HEALTH_TIMEOUT_MS = 1_500;
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

export interface LoopbackTarget {
  readonly protocol: "http:" | "https:";
  readonly socketHost: string;
  readonly hostHeader: string;
  readonly port: number;
  readonly basePath: string;
}

export class OpenhandsStartError extends Error {
  readonly reasonKind: "unconfigured" | "unreachable";
  constructor(reasonKind: "unconfigured" | "unreachable", message: string) {
    super(message);
    this.reasonKind = reasonKind;
  }
}

/** 校验并拆解本机回环地址；非回环或带账密/查询串/片段一律回 undefined。 */
export function parseLoopbackServerUrl(raw: string | undefined): LoopbackTarget | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return undefined;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return undefined;
  }
  const port =
    url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return {
    protocol: url.protocol,
    socketHost: url.hostname.replace(/^\[|\]$/g, ""),
    hostHeader: url.host,
    port,
    basePath: url.pathname.replace(/\/+$/, ""),
  };
}

const activeAgents = new Set<http.Agent>();

export function createSessionAgent(protocol: "http:" | "https:"): http.Agent {
  const agent =
    protocol === "https:"
      ? new https.Agent({ keepAlive: true, maxSockets: 4 })
      : new http.Agent({ keepAlive: true, maxSockets: 4 });
  activeAgents.add(agent);
  return agent;
}

export function releaseAgent(agent: http.Agent): void {
  if (activeAgents.delete(agent)) agent.destroy();
}

/** 平台关停兜底：销毁所有仍在册的回环连接池（2026-12-10 T-0113 §2.2）。 */
export function destroyAllOpenhandsAgents(): void {
  for (const agent of activeAgents) agent.destroy();
  activeAgents.clear();
}

export async function loopbackHttpRequest(input: {
  target: LoopbackTarget;
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  apiKey?: string | undefined;
  timeoutMs: number;
  agent: http.Agent | false;
}): Promise<{ status: number; body: string }> {
  const payload =
    input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body), "utf8");
  const headers: Record<string, string> = {
    Host: input.target.hostHeader,
    Accept: "application/json",
  };
  if (input.apiKey !== undefined && input.apiKey !== "") {
    headers["X-Session-API-Key"] = input.apiKey;
  }
  if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(payload.byteLength);
  }
  const mod = input.target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = mod.request(
      {
        hostname: input.target.socketHost,
        port: input.target.port,
        method: input.method,
        path: `${input.target.basePath}${input.path}`,
        headers,
        agent: input.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes <= MAX_HTTP_BODY_BYTES) chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done(() => resolve({ status: res.statusCode ?? 0, body: text }));
        });
        res.on("error", (err) => done(() => reject(err)));
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("OpenHands loopback request timeout"));
    }, input.timeoutMs);
    timer.unref?.();
    req.on("error", (err) => done(() => reject(err)));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** 回环 /health 存活探针（零子进程、零代理，HTTP 200 为真，§1.2）。 */
export async function checkOpenhandsHealth(
  config: OpenhandsRuntimeConfig | undefined,
): Promise<boolean> {
  const target = parseLoopbackServerUrl(config?.serverUrl);
  if (target === undefined) return false;
  try {
    const res = await loopbackHttpRequest({
      target,
      method: "GET",
      path: "/health",
      apiKey: config?.apiKey,
      timeoutMs: config?.healthTimeoutMs ?? DEFAULT_OPENHANDS_HEALTH_TIMEOUT_MS,
      agent: false,
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.byteLength;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    head[1] = 0x80 | len;
  } else if (len < 65536) {
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  return Buffer.concat([head, mask, masked]);
}

export interface LoopbackWsHandle {
  close(): void;
}

export function connectLoopbackWebSocket(input: {
  target: LoopbackTarget;
  path: string;
  apiKey?: string | undefined;
  onTextFrame(text: string): void;
  onClose(error?: Error): void;
}): LoopbackWsHandle {
  const socket =
    input.target.protocol === "https:"
      ? tls.connect({
          host: input.target.socketHost,
          port: input.target.port,
          servername: input.target.socketHost,
        })
      : net.connect({ host: input.target.socketHost, port: input.target.port });
  const secKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(`${secKey}${WS_GUID}`).digest("base64");
  let upgraded = false;
  let closed = false;
  let buf: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];

  const finishClose = (err?: Error): void => {
    if (closed) return;
    closed = true;
    socket.destroy();
    input.onClose(err);
  };

  const drainFrames = (): void => {
    while (buf.byteLength >= 2) {
      const b0 = buf[0] ?? 0;
      const b1 = buf[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.byteLength < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.byteLength < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_FRAME_BYTES)) {
          finishClose(new Error("WS frame exceeds max size"));
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_WS_FRAME_BYTES) {
        finishClose(new Error("WS frame exceeds max size"));
        return;
      }
      const maskBytes = isMasked ? 4 : 0;
      if (buf.byteLength < offset + maskBytes + len) return;
      let payload = buf.subarray(offset + maskBytes, offset + maskBytes + len);
      if (isMasked) {
        const mask = buf.subarray(offset, offset + 4);
        const copy = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) copy[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
        payload = copy;
      }
      buf = buf.subarray(offset + maskBytes + len);
      if (opcode === 0x8) {
        if (!closed && socket.writable) socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
        finishClose();
        return;
      }
      if (opcode === 0x9) {
        if (!closed && socket.writable) socket.write(encodeClientFrame(0x0a, payload));
        continue;
      }
      if (opcode === 0x0a) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        fragments.push(Buffer.from(payload));
        if (fin) {
          const text = Buffer.concat(fragments).toString("utf8");
          fragments = [];
          input.onTextFrame(text);
        }
      }
    }
  };

  const connectEvent = input.target.protocol === "https:" ? "secureConnect" : "connect";
  socket.once(connectEvent, () => {
    const lines = [
      `GET ${input.target.basePath}${input.path} HTTP/1.1`,
      `Host: ${input.target.hostHeader}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${secKey}`,
      "Sec-WebSocket-Version: 13",
    ];
    if (input.apiKey !== undefined && input.apiKey !== "") {
      lines.push(`X-Session-API-Key: ${input.apiKey}`);
    }
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  });

  socket.on("data", (chunk: Buffer) => {
    buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk]);
    if (!upgraded) {
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buf.byteLength > 32 * 1024) finishClose(new Error("WS header too large"));
        return;
      }
      const head = buf.subarray(0, end).toString("latin1");
      buf = buf.subarray(end + 4);
      const lines = head.split("\r\n");
      if (!(lines[0] ?? "").startsWith("HTTP/1.1 101")) {
        finishClose(new Error(`WS upgrade rejected: ${lines[0] ?? "empty"}`));
        return;
      }
      let accept = "";
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === "sec-websocket-accept") {
          accept = line.slice(idx + 1).trim();
        }
      }
      if (accept !== expectedAccept) {
        finishClose(new Error("WS Sec-WebSocket-Accept mismatch"));
        return;
      }
      upgraded = true;
    }
    drainFrames();
  });

  socket.on("error", (err) => finishClose(err));
  socket.on("close", () => finishClose(upgraded ? undefined : new Error("WS closed pre-upgrade")));

  return {
    close() {
      if (closed) return;
      closed = true;
      try {
        if (upgraded && socket.writable) socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
      } catch {
        // 套接口正在收尾时写失败直接忽略。
      }
      socket.destroy();
    },
  };
}
