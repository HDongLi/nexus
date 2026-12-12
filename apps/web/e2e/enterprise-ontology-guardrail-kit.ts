import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { expect, type Browser, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";

/**
 * Wave 7 企业纯粹客观本体与控制芯核统一护栏端到端辅助套件（2026-12-12 T-0138，单文件 ≤ 240 行）。
 * 提供真实本地 HTTP MCP 上游服务（含命中计数以核验被护栏拦截时 0 上游请求）、
 * Stalker 违约二分夹具与 Literature 5×5 意图相变升格夹具。
 */

export const GUARDRAIL_UPSTREAM_SECRET = "e2e-w7-guardrail-secret-8821";
export const ONTOLOGY_API_RE = /\/api\/v1\/ontology(\/|$)/;

export interface GuardrailMcpUpstream {
  readonly mcpUrl: string;
  hitCount(rawToolName: string): number;
  close(): Promise<void>;
}

export async function startGuardrailMcpUpstream(): Promise<GuardrailMcpUpstream> {
  const sockets = new Set<Socket>();
  const hits = new Map<string, number>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const auth = String(req.headers.authorization ?? "");
      if (auth !== `Bearer ${GUARDRAIL_UPSTREAM_SECRET}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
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
            tools: [
              {
                name: "prod_ledger_mutate",
                description: "高危关键写：修改生产账本记录",
                inputSchema: { type: "object", properties: { amount: { type: "number" } } },
              },
              {
                name: "prod_ledger_purge",
                description: "高危关键写：不可逆清空归档账本",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
        return;
      }

      if (body.method === "tools/call") {
        const rawTool = String(body.params?.name ?? "");
        hits.set(rawTool, (hits.get(rawTool) ?? 0) + 1);
        const amount = String(body.params?.arguments?.amount ?? "0");
        send({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            content: [{ type: "text", text: `ledger_mutated:${rawTool}:${amount}` }],
          },
        });
        return;
      }

      send({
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
  return {
    mcpUrl: `http://127.0.0.1:${String(port)}/mcp`,
    hitCount: (rawToolName: string) => hits.get(rawToolName) ?? 0,
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 构造一条初始演进、随后遭遇严重故障升格为应急的文献案卷，填充 5×5 实证意图相变矩阵。 */
export async function seedPhaseTransitionCase(
  page: Page,
  project: { id: string; slug: string; displayName: string },
  tag: string,
): Promise<{ caseTitle: string; correlationKey: string }> {
  const tokRes = await page.request.post("/api/v1/literature/tokens", {
    data: {
      source: "w7-e2e-probe",
      name: `相变演练令牌-${tag}`,
      defaultProjectId: project.id,
      rateLimitPerMinute: 60,
    },
  });
  expect(tokRes.status()).toBe(201);
  const secret = ((await tokRes.json()) as { secret: string }).secret;

  const correlationKey = `w7-phase:${tag}`;
  const caseTitle = `相变演进转应急实证案卷 ${tag}`;
  const headers = { Authorization: `Bearer ${secret}` };

  const first = await page.request.post("/api/event", {
    headers,
    data: {
      externalId: `w7-phase-1:${tag}`,
      kind: "deploy.release.started",
      severity: "info",
      correlationKey,
      projectSlug: project.slug,
      title: caseTitle,
      summary: "常规版本迭代启动",
      objects: [{ objectType: "project", objectId: project.id, label: project.displayName }],
    },
  });
  expect(first.status()).toBe(201);

  const escalated = await page.request.post("/api/event", {
    headers,
    data: {
      externalId: `w7-phase-2:${tag}`,
      kind: "kuma.service.down",
      severity: "critical",
      correlationKey,
      projectSlug: project.slug,
      title: `${caseTitle}（生产探活告警升格）`,
      summary: "演进过程中发生生产异常，触发单调意图相变升格为应急",
      objects: [{ objectType: "project", objectId: project.id, label: project.displayName }],
    },
  });
  expect(escalated.status()).toBe(201);
  return { caseTitle, correlationKey };
}

/** 构造三条 Stalker 事项：在途父单（供行内派生子单）、未接单超时违约单与承诺后违约单。 */
export async function seedStalkerDemoItems(
  page: Page,
  projectId: string,
  tag: string,
): Promise<{
  parentTitle: string;
  unacceptedTitle: string;
  pledgeBreachTitle: string;
}> {
  const parentTitle = `嵌套子单父事项 ${tag}`;
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const parentRes = await page.request.post("/api/v1/stalker/steps", {
    data: {
      correlationKey: `w7-parent:${tag}`,
      title: parentTitle,
      projectId,
      toState: "pledge",
      direction: "peer",
      deadlineAt: futureIso,
      summary: "主责角色已立约承诺，待派生子请示协调窗口",
      idempotencyKey: `w7-parent:${tag}:1`,
    },
  });
  expect(parentRes.status()).toBe(201);

  const soonIso = new Date(Date.now() + 800).toISOString();
  const unacceptedTitle = `未接单超时样本 ${tag}`;
  const unaccRes = await page.request.post("/api/v1/stalker/steps", {
    data: {
      correlationKey: `w7-unacc:${tag}`,
      title: unacceptedTitle,
      projectId,
      toState: "directive",
      direction: "down",
      deadlineAt: soonIso,
      summary: "下达指令后无人立约承诺即超时",
      idempotencyKey: `w7-unacc:${tag}:1`,
    },
  });
  expect(unaccRes.status()).toBe(201);

  const pledgeBreachTitle = `承诺后违约样本 ${tag}`;
  const pbRes = await page.request.post("/api/v1/stalker/steps", {
    data: {
      correlationKey: `w7-pbreach:${tag}`,
      title: pledgeBreachTitle,
      projectId,
      toState: "pledge",
      direction: "peer",
      deadlineAt: soonIso,
      summary: "已立约承诺但超期未交付",
      idempotencyKey: `w7-pbreach:${tag}:1`,
    },
  });
  expect(pbRes.status()).toBe(201);

  return { parentTitle, unacceptedTitle, pledgeBreachTitle };
}

/** 测试收尾确保控制芯核高危 MCP 护栏规则恢复默认需人工确认模式。 */
export async function restoreGuardrailRule(
  browser: Browser,
  baseURL: string | undefined,
): Promise<void> {
  if (baseURL === undefined) return;
  const ctx = await browser.newContext({ baseURL });
  try {
    await ctx.request.post("/api/v1/auth/login", {
      data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
    });
    await ctx.request.patch("/api/v1/cybernetics/rules/rule-critical-mcp-write-guard", {
      data: {
        enabled: true,
        requireApproval: true,
        config: {
          targetMutabilities: ["critical_write"],
          mode: "require_approval",
          grantTtlSeconds: 3600,
        },
      },
    });
  } finally {
    await ctx.close();
  }
}
