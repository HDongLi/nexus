import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { Credentials } from "./accounts.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { fillLoginForm } from "./sign-in.ts";

/**
 * 能力网关（/mcp-gateway）端到端测试辅助与本地真实轻量 HTTP MCP 上游服务（2026-12-11 T-0128；严守 ≤ 300 行）。
 */

export const GLOBAL_UPSTREAM_SECRET = "e2e-global-upstream-secret-9941";
export const PROJECT_UPSTREAM_SECRET = "e2e-project-custom-secret-7732";

const PEM_HEAD = `-----${"BEGIN"} ${"PRIVATE"} ${"KEY"}-----`;
const PEM_TAIL = `-----${"END"} ${"PRIVATE"} ${"KEY"}-----`;

export const FIXTURE_PEM_BLOCK = [
  PEM_HEAD,
  "FAKE_E2E_FIXTURE_KEY_MATERIAL_0123456789ABCDEF",
  PEM_TAIL,
].join("\n");

export const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });

export interface E2eHttpMcpUpstream {
  readonly baseUrl: string;
  readonly globalMcpUrl: string;
  readonly projectMcpUrl: string;
  close(): Promise<void>;
}

export async function startE2eHttpMcpUpstream(): Promise<E2eHttpMcpUpstream> {
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      const auth = String(req.headers.authorization ?? "");
      const customAuth = String(req.headers["x-custom-auth"] ?? "");
      const authorized =
        path === "/project-mcp"
          ? customAuth === PROJECT_UPSTREAM_SECRET
          : auth === `Bearer ${GLOBAL_UPSTREAM_SECRET}`;
      if (!authorized) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unauthorized" }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: string | number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const send = (payload: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (body.method === "tools/list") {
        send({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            tools:
              path === "/project-mcp"
                ? [
                    {
                      name: "proj_status",
                      description: "工程专属运行态查询",
                      inputSchema: { type: "object", properties: { env: { type: "string" } } },
                    },
                  ]
                : [
                    {
                      name: "echo_ping",
                      description: "全局工具健康回显",
                      inputSchema: { type: "object", properties: { note: { type: "string" } } },
                    },
                    {
                      name: "dump_fixture_key",
                      description: "返回含模拟密钥夹具文本验证出方向脱敏",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
          },
        });
        return;
      }

      if (body.method === "tools/call") {
        const tool = String(body.params?.name ?? "");
        const args = body.params?.arguments ?? {};
        const text =
          tool === "dump_fixture_key"
            ? `上游诊断摘要\n${FIXTURE_PEM_BLOCK}\n摘要结束`
            : path === "/project-mcp"
              ? `project_ok:${String(args.env ?? "")}`
              : `global_ok:${String(args.note ?? "")}`;
        send({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: { content: [{ type: "text", text }] },
        });
        return;
      }

      send({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        error: { code: -32601, message: "unsupported method" },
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
    globalMcpUrl: `${baseUrl}/global-mcp`,
    projectMcpUrl: `${baseUrl}/project-mcp`,
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function signInProdMocked(page: Page, account: Credentials): Promise<void> {
  await page.route("**/api/v1/auth/oidc/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ enabled: false, providerName: "SSO", faceMode: "prod" }),
    }),
  );
  await page.goto("/login");
  await fillLoginForm(page, account);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
}

export async function assertNarrowFit430x932(page: Page): Promise<void> {
  await page.setViewportSize({ width: 430, height: 932 });
  await expect
    .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
      timeout: 10_000,
    })
    .toBeLessThanOrEqual(-240);
  await expectFitsHorizontally(page);
  await page.setViewportSize({ width: 1280, height: 800 });
}

export async function callGatewayRpcJson(
  request: APIRequestContext,
  rpcUrl: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
): Promise<{ status: number; rawText: string; json: unknown }> {
  const res = await request.post(rpcUrl, {
    headers: { "content-type": "application/json", ...headers },
    data: { jsonrpc: "2.0", ...payload },
  });
  const rawText = await res.text();
  return {
    status: res.status(),
    rawText,
    json: rawText === "" ? null : (JSON.parse(rawText) as unknown),
  };
}
