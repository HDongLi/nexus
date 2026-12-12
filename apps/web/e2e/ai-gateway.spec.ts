// AI 网关管理页与真实中继闭环端到端走查（规格 GW-52..GW-56，设计 P5，2026-12-07 W2-P5-FE）。
// 运行在 chromium-platform 串行项目（playwright.config.ts），与仓内独立进程假上游 fake-upstream.ts 对接。
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const AI_UPSTREAM_PORT = Number(process.env.E2E_AI_UPSTREAM_PORT ?? 0);
const UPSTREAM_URL = `http://127.0.0.1:${String(AI_UPSTREAM_PORT)}/v1`;

async function withAdmin(
  browser: Browser,
  run: (request: APIRequestContext) => Promise<void>,
): Promise<void> {
  const base = test.info().project.use.baseURL;
  if (base === undefined) throw new Error("缺少 baseURL");
  const context = await browser.newContext({ baseURL: base });
  try {
    const login = await context.request.post("/api/v1/auth/login", {
      data: { username: ACCOUNTS.main.username, password: ACCOUNTS.main.password },
    });
    expect(login.status()).toBe(200);
    await run(context.request);
  } finally {
    await context.close();
  }
}

/** 将 AI 网关配置、路由、供应商与应用还原为空白态，确保重试或重跑互不污染。 */
async function resetGatewayState(request: APIRequestContext): Promise<void> {
  await request.patch("/api/v1/ai-gateway/config", {
    data: { enabled: false, defaultProviderId: null, strictModels: false },
  });
  const routesRes = await request.get("/api/v1/ai-gateway/routes");
  if (routesRes.status() === 200) {
    const { routes, defaultCapability } = (await routesRes.json()) as {
      routes: Array<{ capability: string }>;
      defaultCapability: string;
    };
    const ordered = [
      ...routes.filter((r) => r.capability !== defaultCapability),
      ...routes.filter((r) => r.capability === defaultCapability),
    ];
    for (const r of ordered) {
      await request.delete(`/api/v1/ai-gateway/routes/${encodeURIComponent(r.capability)}`);
    }
  }
  const providersRes = await request.get("/api/v1/ai-gateway/providers");
  if (providersRes.status() === 200) {
    const { providers } = (await providersRes.json()) as { providers: Array<{ id: string }> };
    for (const p of providers) await request.delete(`/api/v1/ai-gateway/providers/${p.id}`);
  }
  const appsRes = await request.get("/api/v1/ai-gateway/apps");
  if (appsRes.status() === 200) {
    const { apps } = (await appsRes.json()) as { apps: Array<{ id: string }> };
    for (const a of apps) await request.delete(`/api/v1/ai-gateway/apps/${a.id}`);
  }
}

async function openGatewayAsAdmin(page: Page, tab?: "providers" | "routes" | "apps") {
  await signIn(page);
  await page.goto(tab === undefined ? "/ai-gateway" : `/ai-gateway?tab=${tab}`);
  await expect(page.getByRole("heading", { level: 1, name: "AI 网关" })).toBeVisible({
    timeout: 15_000,
  });
}

test.describe.serial("AI 网关管理页与真实中继闭环", () => {
  test.beforeAll(async ({ browser }) => {
    expect(AI_UPSTREAM_PORT, "run.ts 应通过 E2E_AI_UPSTREAM_PORT 传入假上游端口").toBeGreaterThan(
      0,
    );
    await withAdmin(browser, resetGatewayState);
  });

  test.afterAll(async ({ browser }) => {
    await withAdmin(browser, resetGatewayState);
  });

  test("建供应商、检测并拉取模型自动回填、设为默认并验证禁删与接入指引零路径", async ({ page }) => {
    const clean = watchForMistakes(page);
    await signIn(page);
    await page.goto("/system");

    const navLink = page.getByRole("link", { name: /^AI 网关/ });
    await expect(navLink).toBeVisible({ timeout: 15_000 });
    await navLink.click();
    await expect(page.getByRole("heading", { level: 1, name: "AI 网关" })).toBeVisible({
      timeout: 15_000,
    });

    // 折叠接入指引：只展示当前源下的 relay 与 capabilities，绝不含服务器绝对路径或 .jsonl（GW-54）。
    await page.getByText("应用接入指引", { exact: true }).click();
    const overview = page.getByRole("region", { name: "AI 网关健康概览" });
    await expect(overview).toContainText("/api/v1/ai-gateway/relay");
    await expect(overview).toContainText("/api/v1/ai-gateway/capabilities");
    const guideText = await overview.innerText();
    expect(guideText).not.toContain(".jsonl");
    expect(guideText).not.toMatch(/\/Users\/|C:\\|DATA_DIR/);

    // 新增供应商（凭据填环境变量名 AI_GATEWAY_KEY_E2E）。
    await page.getByRole("button", { name: "新增供应商" }).click();
    const dialog = page.getByRole("dialog", { name: "新增供应商" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("短名（slug）").fill("fake-e2e");
    await dialog.getByLabel("显示名称").fill("假上游服务");
    await dialog.getByLabel("接口根地址").fill(UPSTREAM_URL);
    await dialog.getByLabel("凭据环境变量名").fill("AI_GATEWAY_KEY_E2E");
    await dialog.getByRole("button", { name: "新增供应商", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    const card = page.getByRole("region", { name: "供应商 假上游服务" });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText("已配", { exact: true })).toBeVisible();

    // 按表单现值「检测并拉取模型」自动回填模型清单并保存。
    await card.getByRole("button", { name: "检测并拉取模型", exact: true }).click();
    await expect(card.getByText(/✓ 联通 · \d+ms · 拉取 3 个模型/)).toBeVisible({ timeout: 15_000 });
    await expect(card.getByLabel("模型清单")).toHaveValue(/fake-text-v1/);
    await card.getByRole("button", { name: "保存", exact: true }).click();
    await expect(card.getByText("已保存供应商配置。")).toBeVisible({ timeout: 15_000 });

    // 设为默认后展示「默认」徽章，删除按钮禁用且常显原因。
    await card.getByRole("button", { name: "设为默认", exact: true }).click();
    await expect(card.getByText("默认", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(card.getByRole("button", { name: "删除", exact: true })).toBeDisabled();
    await expect(card.getByText(/正设为默认供应商/)).toBeVisible();
    clean();
  });

  test("模型路由按表单现值 1-token 探针、保存并启用网关后侧栏与概览健康灯变绿，停用走两步确认", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await openGatewayAsAdmin(page);

    await page.getByRole("tab", { name: "模型路由", exact: true }).click();
    await expect(page).toHaveURL(/tab=routes/);

    const textRow = page.getByRole("listitem", { name: "能力路由 text" });
    await expect(textRow).toBeVisible({ timeout: 15_000 });
    // 供应商模型清单非空，模型控件为下拉选择。
    const modelSelect = textRow.getByLabel("模型", { exact: true });
    await expect(modelSelect).toHaveJSProperty("tagName", "SELECT");
    await modelSelect.selectOption("fake-text-v1");

    // 不保存直接发起 1-token 探针，验证按表单现值探测。
    await textRow.getByRole("button", { name: "测试 (1 token)", exact: true }).click();
    await expect(textRow.getByText(/✓ \d+ms · fake-text-v1/)).toBeVisible({ timeout: 15_000 });

    await textRow.getByRole("button", { name: "保存", exact: true }).click();
    await expect(textRow.getByText("已保存能力路由。")).toBeVisible({ timeout: 15_000 });
    await expect(textRow.getByText("已配置", { exact: true })).toBeVisible();

    // 启用网关 -> 页头与侧栏健康灯均变绿（1/1）。
    await page.getByRole("button", { name: "启用网关", exact: true }).click();
    const disableBtn = page.getByRole("button", { name: "停用网关", exact: true });
    await expect(disableBtn).toBeVisible({ timeout: 15_000 });

    const overview = page.getByRole("region", { name: "AI 网关健康概览" });
    await expect(overview.getByText("健康", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(overview.getByText("已联通 1/1 家上游")).toBeVisible();
    await expect(page.getByRole("link", { name: /AI 网关/ })).toContainText("1/1", {
      timeout: 20_000,
    });

    // 停用网关走两步确认并常显 503 后果，再重新启用供后续中继用例使用。
    await disableBtn.click();
    await expect(page.getByText("停用后所有应用调用 AI 网关将立即返回 503")).toBeVisible();
    await page.getByRole("button", { name: /^再点一次确认停用/ }).click();
    await expect(page.getByRole("button", { name: "启用网关", exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "启用网关", exact: true }).click();
    await expect(overview.getByText("健康", { exact: true })).toBeVisible({ timeout: 20_000 });
    clean();
  });

  test("签发一次性明文令牌、非流式与 SSE 流式真实记账、日配额 429、两步轮换与吊销", async ({
    page,
  }) => {
    const clean = watchForMistakes(page);
    await openGatewayAsAdmin(page, "apps");

    await page.getByRole("button", { name: "签发应用令牌" }).click();
    const dialog = page.getByRole("dialog", { name: "签发应用令牌" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("应用短名").fill("demo-app");
    await dialog.getByLabel("显示名称（可选）").fill("演示应用");
    await dialog.getByRole("button", { name: "签发令牌", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    const tokenEl = page.getByTestId("ai-gateway-revealed-token");
    await expect(tokenEl).toBeVisible({ timeout: 15_000 });
    const token1 = (await tokenEl.innerText()).trim();
    expect(token1).toMatch(/^nx_gw_/);
    await expect(page.getByRole("button", { name: "复制令牌", exact: true })).toBeVisible();

    // 刷新页面后明文消失，只剩前缀掩码（GW-54）。
    await page.reload();
    await expect(page.getByTestId("ai-gateway-revealed-token")).toHaveCount(0);
    const appRow = page.getByRole("listitem", { name: "应用 demo-app" });
    await expect(appRow).toBeVisible({ timeout: 15_000 });
    await expect(appRow).toContainText(`${token1.slice(0, 12)}…`);

    // 持应用令牌发起非流式与 SSE 流式调用（真实假上游返回 prompt=12, completion=8, total=20）。
    const nonStream = await page.request.post("/api/v1/ai-gateway/relay/chat/completions", {
      headers: { authorization: `Bearer ${token1}` },
      data: { model: "text", stream: false, messages: [{ role: "user", content: "hi" }] },
    });
    expect(nonStream.status()).toBe(200);

    const streamRes = await page.request.post("/api/v1/ai-gateway/relay/chat/completions", {
      headers: { authorization: `Bearer ${token1}` },
      data: { model: "text", stream: true, messages: [{ role: "user", content: "stream hi" }] },
    });
    expect(streamRes.status()).toBe(200);
    expect(streamRes.headers()["content-type"]).toContain("text/event-stream");
    expect(await streamRes.text()).toContain('"usage"');

    // 刷新用量：矩阵与近期明细展示流式与非流式累计 40 tok（流式真实非零）。
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    const matrix = page.getByRole("table", { name: "应用按日用量矩阵" });
    await expect(matrix).toBeVisible({ timeout: 15_000 });
    await expect(matrix).toContainText("demo-app");
    await expect(matrix).toContainText("40 tok");

    const recordsList = page.getByRole("list", { name: "近期调用明细列表" });
    await expect(recordsList.locator("li")).toHaveCount(2, { timeout: 15_000 });
    const streamRecord = recordsList.locator("li").filter({ hasText: "流式" }).first();
    await expect(streamRecord).toBeVisible();
    await expect(streamRecord).toContainText("20 tok");

    // 设置日配额为 40（当前已用 40），下一次调用立回 429 ai_gateway_quota_exceeded。
    await appRow.getByLabel("日配额（留空=不限）").fill("40");
    await appRow.getByRole("button", { name: "保存配额", exact: true }).click();
    await expect(appRow.getByText(/已更新日配额为 40 tok/)).toBeVisible({ timeout: 15_000 });

    const exceeded = await page.request.post("/api/v1/ai-gateway/relay/chat/completions", {
      headers: { authorization: `Bearer ${token1}` },
      data: { model: "text", stream: false, messages: [{ role: "user", content: "over" }] },
    });
    expect(exceeded.status()).toBe(429);
    expect(((await exceeded.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_quota_exceeded",
    );

    // 两步轮换：旧令牌立回 401，新令牌可调用 /capabilities。
    await appRow.getByRole("button", { name: "轮换", exact: true }).click();
    await appRow.getByRole("button", { name: /^再点一次确认轮换/ }).click();
    await expect(tokenEl).toBeVisible({ timeout: 15_000 });
    const token2 = (await tokenEl.innerText()).trim();
    expect(token2).toMatch(/^nx_gw_/);
    expect(token2).not.toBe(token1);

    const oldCaps = await page.request.get("/api/v1/ai-gateway/capabilities", {
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(oldCaps.status()).toBe(401);
    const newCaps = await page.request.get("/api/v1/ai-gateway/capabilities", {
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(newCaps.status()).toBe(200);

    // 两步吊销：令牌立回 401，历史用量矩阵仍保留。
    await appRow.getByRole("button", { name: "吊销", exact: true }).click();
    await appRow.getByRole("button", { name: /^再点一次确认吊销/ }).click();
    await expect(appRow).toHaveCount(0, { timeout: 15_000 });
    const revokedCaps = await page.request.get("/api/v1/ai-gateway/capabilities", {
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(revokedCaps.status()).toBe(401);
    await expect(matrix).toContainText("demo-app");
    clean();
  });

  test("500 模拟失败常显错误条、430px 窄屏无横向溢出、非管理员无入口且零管理请求", async ({
    page,
    browser,
  }) => {
    const clean = watchForMistakes(page);
    await openGatewayAsAdmin(page);

    // 模拟 500：面板常显带请求号的错误条，且不滞留「正在加载供应商清单……」（GW-55）。
    await page.route(/\/api\/v1\/ai-gateway\/providers$/, (route) =>
      route.fulfill({
        status: 500,
        json: {
          error: {
            code: "internal_error",
            message: "服务器内部错误",
            requestId: "req-e2e-gw-500",
          },
        },
      }),
    );
    await page.reload();
    await expect(page.getByText(/供应商清单拉取失败/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("req-e2e-gw-500")).toBeVisible();
    await expect(page.getByText("正在加载供应商清单……")).toHaveCount(0);
    await page.unroute(/\/api\/v1\/ai-gateway\/providers$/);

    // 430px 窄屏三个页签均无整页横向溢出（GW-55）。
    await page.setViewportSize({ width: 430, height: 860 });
    for (const tab of ["providers", "routes", "apps"] as const) {
      await page.goto(`/ai-gateway?tab=${tab}`);
      await expect(page.getByRole("heading", { level: 1, name: "AI 网关" })).toBeVisible({
        timeout: 15_000,
      });
      await expectFitsHorizontally(page);
    }

    // 非管理员：侧栏无入口，直访 /ai-gateway 见挡板卡且零 /api/v1/ai-gateway/* 请求（GW-52）。
    const base = test.info().project.use.baseURL;
    if (base === undefined) throw new Error("缺少 baseURL");
    const nonAdminCtx = await browser.newContext({ baseURL: base });
    try {
      const nonAdminPage = await nonAdminCtx.newPage();
      const nonAdminClean = watchForMistakes(nonAdminPage);
      const asked: string[] = [];
      nonAdminPage.on("request", (req) => asked.push(req.url()));

      await signIn(nonAdminPage, ACCOUNTS.other);
      await expect(nonAdminPage.getByRole("link", { name: /^AI 网关/ })).toHaveCount(0);
      await nonAdminPage.goto("/ai-gateway");
      await expect(nonAdminPage.getByText("需要管理员")).toBeVisible({ timeout: 15_000 });
      expect(asked.filter((u) => u.includes("/api/v1/ai-gateway"))).toEqual([]);
      nonAdminClean();
    } finally {
      await nonAdminCtx.close();
    }
    clean();
  });
});
