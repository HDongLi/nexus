import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS, type Credentials } from "./accounts.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { fillLoginForm } from "./sign-in.ts";

/**
 * Wave 3（待我接球、文献馆、控制芯核）端到端测试辅助套件（2026-12-11 T-0122，单文件 ≤ 300 行）。
 */

export const AI_UPSTREAM_PORT = Number(process.env.E2E_AI_UPSTREAM_PORT ?? 0);
export const UPSTREAM_URL = `http://127.0.0.1:${String(AI_UPSTREAM_PORT)}/v1`;

export const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });

export const GOVERNANCE_API_RE =
  /\/api\/v1\/(stalker|literature|cybernetics|bridge\/ai-gateway-nodes)/;
export const CYBERNETICS_ADMIN_API_RE = /\/api\/v1\/(cybernetics|bridge\/ai-gateway-nodes)/;

/** 430×932 窄屏视口零横向溢出断言，跑完恢复 1280×800 桌面视口。 */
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
  await expect(page.getByRole("heading", { level: 1, name: "应用大厅" })).toBeVisible({
    timeout: 15_000,
  });
}

export async function createIsolatedProject(
  page: Page,
  slug: string,
  displayName: string,
): Promise<{ id: string; slug: string; displayName: string }> {
  const res = await page.request.post("/api/v1/projects", {
    data: { slug, displayName },
  });
  expect(res.status()).toBe(201);
  const body = (await res.json()) as { project: { id: string; slug: string; displayName: string } };
  return body.project;
}

export async function seedBlockedSandboxItem(
  page: Page,
  projectId: string,
  taskName: string,
): Promise<{ sandboxId: string; sessionId: string; titleNeedle: string }> {
  const created = await page.request.post(`/api/v1/projects/${projectId}/sandboxes`, {
    data: { task: taskName },
  });
  expect(created.status()).toBe(201);
  const { sandbox } = (await created.json()) as {
    sandbox: { id: string; sessionId: string };
  };

  await expect
    .poll(
      async () => {
        const res = await page.request.get(
          `/api/v1/projects/${projectId}/sessions/${sandbox.sessionId}`,
        );
        if (res.status() !== 200) return "";
        return ((await res.json()) as { session: { status: string } }).session.status;
      },
      { timeout: 15_000 },
    )
    .toBe("running");

  const sent = await page.request.post(
    `/api/v1/projects/${projectId}/sessions/${sandbox.sessionId}/messages`,
    { data: { text: "请求工程管理员裁决方案 FAKE_NO_COMMIT FAKE_BLOCKED FAKE_ASK" } },
  );
  expect(sent.ok()).toBe(true);

  return {
    sandboxId: sandbox.id,
    sessionId: sandbox.sessionId,
    titleNeedle: `沙盒施工：${taskName}`,
  };
}

export async function seedMarkovAndExpiringItems(
  page: Page,
  projectId: string,
  tag: string,
): Promise<{ closedTitle: string; overdueTitle: string }> {
  const closedKey = `w3-closed:${tag}`;
  const closedTitle = `马尔可夫闭合样本事项 ${tag}`;

  const steps: ReadonlyArray<{
    toState: string;
    direction: string;
    resolution?: string;
    summary: string;
    seq: string;
    title?: string;
  }> = [
    {
      toState: "opinion",
      direction: "peer",
      summary: "初始诉求登记",
      seq: "1",
      title: closedTitle,
    },
    { toState: "report", direction: "up", summary: "交付核查证据汇报", seq: "2" },
    {
      toState: "declare",
      direction: "down",
      resolution: "completed",
      summary: "权威验收宣告封存",
      seq: "3",
    },
  ];
  for (const s of steps) {
    const r = await page.request.post("/api/v1/stalker/steps", {
      data: {
        correlationKey: closedKey,
        projectId,
        toState: s.toState,
        direction: s.direction,
        summary: s.summary,
        idempotencyKey: `${closedKey}:${s.seq}`,
        ...(s.title === undefined ? {} : { title: s.title }),
        ...(s.resolution === undefined ? {} : { resolution: s.resolution }),
      },
    });
    expect(r.status()).toBe(201);
  }

  const overdueKey = `w3-overdue:${tag}`;
  const overdueTitle = `死线违约吹哨事项 ${tag}`;
  const soonIso = new Date(Date.now() + 900).toISOString();
  const exp = await page.request.post("/api/v1/stalker/steps", {
    data: {
      correlationKey: overdueKey,
      title: overdueTitle,
      projectId,
      toState: "pledge",
      direction: "peer",
      deadlineAt: soonIso,
      summary: "短死线承诺验证时钟违约",
      idempotencyKey: `${overdueKey}:1`,
    },
  });
  expect(exp.status()).toBe(201);

  return { closedTitle, overdueTitle };
}

export async function cleanupWave3GatewayAndRule(
  browser: Browser,
  baseURL: string | undefined,
  providerId: string | null,
  projectId: string | null,
): Promise<void> {
  if (baseURL === undefined) return;
  const ctx = await browser.newContext({ baseURL });
  try {
    await ctx.request.post("/api/v1/auth/login", {
      data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
    });
    if (projectId !== null) {
      const sbRes = await ctx.request.get(`/api/v1/projects/${projectId}/sandboxes`);
      if (sbRes.status() === 200) {
        const { sandboxes } = (await sbRes.json()) as {
          sandboxes: Array<{ id: string; state: string }>;
        };
        for (const sb of sandboxes.filter((b) => b.state !== "merged" && b.state !== "discarded")) {
          await ctx.request
            .post(`/api/v1/projects/${projectId}/sandboxes/${sb.id}/discard`, {
              data: { force: true },
            })
            .catch(() => undefined);
        }
      }
    }
    await ctx.request.patch("/api/v1/cybernetics/rules/kuma-host-offline-alert", {
      data: { enabled: true, cooldownSeconds: 900 },
    });
    await ctx.request.delete("/api/v1/ai-gateway/routes/embed");
    await ctx.request.delete("/api/v1/ai-gateway/routes/text");
    if (providerId !== null) {
      await ctx.request.delete(`/api/v1/ai-gateway/providers/${providerId}`);
    }
  } finally {
    await ctx.close();
  }
}
