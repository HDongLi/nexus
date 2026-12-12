import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { call, type Reply, type TestApp } from "./kit.ts";

/**
 * 集成测试用真实轻量 HTTP MCP 上游服务器（2026-12-11 T-0127，设计 §6.2）：
 * 基于 node:http 监听 127.0.0.1:0 空闲端口，强制校验上游认证头（Bearer 或 X-Upstream-Key），
 * 暴露 echo_status、dump_fixture_key（含模拟私钥块夹具）、slow_hang 与 302 重定向端点。
 */

export const UPSTREAM_SECRET = "up-secret-bearer-token-fixture-8821";
export const CUSTOM_HEADER_SECRET = "proj-custom-xkey-fixture-5519";

const PEM_OPEN = `-----${"BEGIN"} ${"PRIVATE"} ${"KEY"}-----`;
const PEM_CLOSE = `-----${"END"} ${"PRIVATE"} ${"KEY"}-----`;

export const FIXTURE_PEM_BLOCK = [
  PEM_OPEN,
  "FAKE_INTEGRATION_FIXTURE_MATERIAL_0123456789ABCDEF",
  PEM_CLOSE,
].join("\n");

export interface RealUpstreamMcpServer {
  readonly baseUrl: string;
  readonly mcpUrl: string;
  readonly redirectUrl: string;
  readonly callLog: Array<{
    method: string;
    toolName?: string;
    authHeader: string;
    customKeyHeader: string;
  }>;
  close(): Promise<void>;
}

export async function startRealHttpMcpUpstream(): Promise<RealUpstreamMcpServer> {
  const callLog: RealUpstreamMcpServer["callLog"] = [];
  const sockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (urlPath === "/redirect-mcp") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      const authHeader = String(req.headers.authorization ?? "");
      const customKeyHeader = String(req.headers["x-upstream-key"] ?? "");
      const expectedOk =
        authHeader === `Bearer ${UPSTREAM_SECRET}` || customKeyHeader === CUSTOM_HEADER_SECRET;
      if (!expectedOk) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unauthorized" }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: string | number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const rpcMethod = String(body.method ?? "");
      callLog.push({
        method: rpcMethod,
        ...(body.params?.name === undefined ? {} : { toolName: body.params.name }),
        authHeader,
        customKeyHeader,
      });

      const replyJson = (payload: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (rpcMethod === "tools/list") {
        const isCustom = urlPath === "/custom-mcp";
        replyJson({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            tools: isCustom
              ? [
                  {
                    name: "query__status",
                    description: "查询工程专属运行状态",
                    inputSchema: { type: "object", properties: { tag: { type: "string" } } },
                  },
                ]
              : [
                  {
                    name: "echo_status",
                    description: "回显健康摘要",
                    inputSchema: { type: "object", properties: { note: { type: "string" } } },
                  },
                  {
                    name: "dump_fixture_key",
                    description: "返回含模拟密钥夹具的诊断输出",
                    inputSchema: { type: "object", properties: {} },
                  },
                  {
                    name: "slow_hang",
                    description: "模拟慢响应超时",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
          },
        });
        return;
      }

      if (rpcMethod === "tools/call") {
        const toolName = String(body.params?.name ?? "");
        if (toolName === "slow_hang") {
          const timer = setTimeout(() => {
            if (!res.destroyed) replyJson({ jsonrpc: "2.0", id: body.id ?? 1, result: {} });
          }, 2_500);
          timer.unref();
          return;
        }
        if (toolName === "dump_fixture_key") {
          replyJson({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              content: [
                {
                  type: "text",
                  text: `诊断输出开始\n${FIXTURE_PEM_BLOCK}\n诊断输出结束`,
                },
              ],
            },
          });
          return;
        }
        replyJson({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            content: [
              {
                type: "text",
                text: `upstream_ok:${toolName}:${String(body.params?.arguments?.note ?? body.params?.arguments?.tag ?? "")}`,
              },
            ],
          },
        });
        return;
      }

      replyJson({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        error: { code: -32601, message: "method not found" },
      });
    });
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    redirectUrl: `${baseUrl}/redirect-mcp`,
    callLog,
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 发送一条 MCP JSON-RPC 2.0 请求到 /api/v1/mcp-gateway/rpc 的轻量测试辅助。 */
export function rpcCall(
  app: TestApp["app"],
  headers: Record<string, string>,
  payload: Record<string, unknown>,
): Promise<Reply> {
  return call(app, "/api/v1/mcp-gateway/rpc", {
    method: "POST",
    headers,
    body: { jsonrpc: "2.0", ...payload },
  });
}
