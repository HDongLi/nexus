import { type Agent, createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 兼容面早拒排空集成测试的 HTTP 辅助（2026-12-06 T-0112 审查）：
 * 从 data-jobs-drain.integration.test.ts 拆出，让主测试文件保持在 400 行以内。
 */

const DEFAULT_PIECE_BYTES = 64 * 1024;

/** 建一层不缓冲请求体的流式 HTTP 反代：上游一断连立刻回 502（与 Vite 开发代理一致）。 */
export function startStreamingProxy(
  upstreamPort: number,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: upstreamPort,
          method: req.method,
          path: req.url,
          headers: req.headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end(`proxy error: ${err.message}`);
        } else {
          res.destroy(err);
        }
      });
      req.pipe(upstream);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({ server, port: address.port });
    });
  });
}

export function makeChunks(totalBytes: number, pieceBytes = DEFAULT_PIECE_BYTES): Uint8Array[] {
  const out: Uint8Array[] = [];
  let left = totalBytes;
  while (left > 0) {
    const size = Math.min(left, pieceBytes);
    out.push(new Uint8Array(size).fill(0x5a));
    left -= size;
  }
  return out;
}

/** 用显式 keep-alive Agent 发一次请求并带回底层套接字引用，核对前后两次确实复用了同一条连接。 */
export function keepAliveCall(options: {
  agent: Agent;
  port: number;
  host: string;
  origin: string;
  method: "GET" | "POST";
  path: string;
  cookie: string;
  body?: Uint8Array;
}): Promise<{ status: number; text: string; socket: unknown; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const headers: Record<string, string> = {
      host: options.host,
      origin: options.origin,
      cookie: options.cookie,
      connection: "keep-alive",
    };
    if (options.body !== undefined) {
      headers["content-type"] = "application/octet-stream";
      headers["content-length"] = String(options.body.byteLength);
    }
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
        agent: options.agent,
      },
      (res) => {
        const parts: Buffer[] = [];
        const socket = res.socket;
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(parts).toString("utf8"),
            socket,
            elapsedMs: performance.now() - started,
          });
        });
        res.on("error", reject);
      },
    );
    req.setTimeout(5_000, () => req.destroy(new Error("keep-alive 请求超时")));
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}
