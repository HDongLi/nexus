// Developer workbench (/dev) end-to-end walkthrough (Phase 2A D1, spec DW-01..DW-18, 2026-12-07):
// Concurrency-safe: creates isolated timestamped projects & non-admin user; never touches
// ACCOUNTS.other, setFakeScript, or global waitSettled. Covers auth gate + ?project return,
// sidebar placement + / compatibility, prod faceMode redirect & zero dev requests, anti-N+1,
// search/filter/invalid-UUID fallback, 5 deep links, inline enqueue, sandbox deep link,
// partial 500 fault isolation with lastGood preservation, header create-project focus sync,
// non-admin zero feedback/counts requests, zero preview/batch-dispatch requests, .dark theme,
// and 430px narrow viewport horizontal fit.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });
const projectRail = (page: Page): Locator => page.getByRole("region", { name: "工程切换轨" });
const focusHeader = (page: Page): Locator => page.getByRole("region", { name: "选中工程抬头" });
const focusQueue = (page: Page): Locator => page.getByRole("region", { name: "聚焦任务队列" });
const focusSandboxes = (page: Page): Locator =>
  page.getByRole("region", { name: "聚焦沙盒与会话" });
const dataSection = (page: Page): Locator =>
  page.getByRole("region", { name: "本工程数据工单与数据地图" });

interface CreatedProject {
  id: string;
  slug: string;
  displayName: string;
}

async function ensureProject(
  page: Page,
  slug: string,
  displayName: string,
): Promise<CreatedProject> {
  const created = await page.request.post("/api/v1/projects", {
    data: { slug, displayName, avatar: "" },
  });
  if (created.status() === 201) {
    return ((await created.json()) as { project: CreatedProject }).project;
  }
  const listed = await page.request.get("/api/v1/projects");
  expect(listed.status()).toBe(200);
  const found = ((await listed.json()) as { projects: CreatedProject[] }).projects.find(
    (item) => item.slug === slug,
  );
  if (found === undefined) throw new Error(`准备工程 ${slug} 失败`);
  return found;
}

test.describe("开发者工作台（/dev）", () => {
  test("未登录回跳、侧栏首位、防 N+1、搜索切换、非法参数回落、快速入队、沙盒直达、局部 500 保留快照、新建联动、深色与 430px 适配", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);

    const retry = String(test.info().retry);
    const alphaSlug = `dw-alpha-${stamp}-${retry}`;
    const betaSlug = `dw-beta-${stamp}-${retry}`;
    const gammaSlug = `dw-gamma-${stamp}-${retry}`;
    const createdSlug = `dw-created-${stamp}-${retry}`;
    const alphaName = `工作台甲 ${stamp}-${retry}`;
    const betaName = `工作台乙 ${stamp}-${retry}`;
    const gammaName = `工作台丙 ${stamp}-${retry}`;
    const createdName = `工作台新建 ${stamp}-${retry}`;

    // 先登录后通过接口准备 3 个隔离工程与 1 个活跃沙盒，再清会话测登录闸回跳（DW-01、DW-08、DW-11）。
    await signIn(page, ACCOUNTS.main);
    const alpha = await ensureProject(page, alphaSlug, alphaName);
    const beta = await ensureProject(page, betaSlug, betaName);
    const gamma = await ensureProject(page, gammaSlug, gammaName);

    const boxTask = `dw-box-${retry}`;
    const madeBox = await page.request.post(`/api/v1/projects/${alpha.id}/sandboxes`, {
      data: { task: boxTask },
    });
    expect([200, 201]).toContain(madeBox.status());
    const boxSessionId = ((await madeBox.json()) as { sandbox: { sessionId: string } }).sandbox
      .sessionId;

    // 1. DW-02：根路由 / 保持「系统状态」，侧栏「开发」组首位为「工作台」。
    await expect(page.getByRole("heading", { level: 1, name: "系统状态" })).toBeVisible();
    const devLinks = mainNav(page)
      .locator("div")
      .filter({ has: page.getByText("开发", { exact: true }) })
      .getByRole("link");
    await expect(devLinks.first()).toHaveText("工作台");

    // 2. DW-01：登出后直访 /dev?project=<alpha.id>，跳 /login 登录后自动回跳保留参数。
    const loggedOut = await page.request.post("/api/v1/auth/logout");
    expect([200, 204, 401]).toContain(loggedOut.status());

    await page.goto(`/dev?project=${alpha.id}`);
    await expect(page).toHaveURL(/\/login\?/, { timeout: 15_000 });
    await fillLoginForm(page, ACCOUNTS.main);

    const sentAfterLogin = recordRequests(page);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/dev\\?project=${alpha.id}$`), { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page).toHaveTitle("开发工作台 · nexus");

    // 3. DW-08 & DW-16 & PR-20：等待聚焦区就绪后断言防 N+1（含 D2 预览仅拉当前工程）与批量派单未打开前零请求。
    await expect(focusHeader(page)).toContainText(alphaName, { timeout: 15_000 });
    await expect(focusSandboxes(page)).toContainText(boxTask, { timeout: 15_000 });
    await expect(dataSection(page)).toContainText(/还没有绑定服务器|权威库/, { timeout: 15_000 });
    await expect(focusQueue(page)).toContainText("在途", { timeout: 15_000 });
    await expect(page.getByRole("region", { name: "开发预览" })).toContainText("已停止", {
      timeout: 15_000,
    });

    const focusUrls = sentAfterLogin.map((req) => req.url);
    for (const suffix of ["/queue/tasks", "/sandboxes", "/data-jobs", "/preview"]) {
      expect(
        focusUrls.some((url) => url.includes(`/api/v1/projects/${alpha.id}${suffix}`)),
        `当前选中工程应拉取 ${suffix}`,
      ).toBe(true);
      expect(
        focusUrls.some((url) => url.includes(`/api/v1/projects/${beta.id}${suffix}`)),
        `未选中工程 beta 不得发 ${suffix}`,
      ).toBe(false);
      expect(
        focusUrls.some((url) => url.includes(`/api/v1/projects/${gamma.id}${suffix}`)),
        `未选中工程 gamma 不得发 ${suffix}`,
      ).toBe(false);
    }
    expect(
      focusUrls.some((url) => url.includes("/batch-dispatch")),
      "未打开批量派单对话框前不得发出 /batch-dispatch 请求",
    ).toBe(false);

    // 管理员可见待分拣意见轻链（DW-05）。
    await expect(page.getByRole("region", { name: "全局态势" })).toContainText("待分拣意见");

    // 4. DW-09 & DW-11：核对 5 个深链与沙盒直达会话链接。
    const shortcuts = page.getByRole("navigation", { name: "工程快捷入口" });
    await expect(shortcuts.getByRole("link", { name: "会话" })).toHaveAttribute(
      "href",
      `/sessions/${alpha.id}`,
    );
    await expect(shortcuts.getByRole("link", { name: "队列" })).toHaveAttribute(
      "href",
      `/projects/${alpha.id}/queue`,
    );
    await expect(shortcuts.getByRole("link", { name: "详情" })).toHaveAttribute(
      "href",
      `/projects/${alpha.id}`,
    );
    await expect(shortcuts.getByRole("link", { name: "文档" })).toHaveAttribute(
      "href",
      `/projects/${alpha.id}/docs`,
    );
    await expect(shortcuts.getByRole("link", { name: "数据" })).toHaveAttribute(
      "href",
      `/projects/${alpha.id}/data`,
    );
    await expect(
      focusSandboxes(page).getByRole("link", { name: "看会话" }).first(),
    ).toHaveAttribute("href", `/sessions/${alpha.id}?session=${boxSessionId}`);

    // 5. DW-10：行内快速入队，不跳页立即在在途列表中看见，且点「完整队列」与队列页数据一致。
    const taskText = `工作台快速入队校验 ${stamp}-${retry}`;
    await focusQueue(page).getByRole("button", { name: "快速入队" }).click();
    await focusQueue(page).getByLabel("任务说明").fill(taskText);
    await focusQueue(page).getByRole("button", { name: "入队", exact: true }).click();
    await expect(focusQueue(page).getByRole("list", { name: "在途任务列表" })).toContainText(
      taskText,
      { timeout: 15_000 },
    );
    await focusQueue(page).getByRole("link", { name: "完整队列" }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${alpha.id}/queue$`));
    await expect(page.getByText(taskText)).toBeVisible({ timeout: 15_000 });
    await page.goto(`/dev?project=${alpha.id}`);
    await expect(dataSection(page)).toContainText(/还没有绑定服务器|权威库/, { timeout: 15_000 });

    // 6. DW-13 & DW-14：拦截 /api/v1/data-map 返回 500，手动刷新——仅数据地图区块常显错误与请求号，
    // 既有 lastGood 快照保留，切换轨与队列区完全不受影响。
    await page.route("**/api/v1/data-map", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "internal_error",
            message: "模拟数据地图故障",
            requestId: "req-dw-datamap-500",
          },
        }),
      }),
    );
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    const mapAlert = dataSection(page).getByRole("alert");
    await expect(mapAlert).toContainText("数据地图拉取失败", { timeout: 15_000 });
    await expect(mapAlert).toContainText("req-dw-datamap-500");
    await expect(dataSection(page)).toContainText(/还没有绑定服务器|权威库/);
    await expect(focusQueue(page).getByRole("alert")).toHaveCount(0);
    await page.unroute("**/api/v1/data-map");

    // 7. DW-06：本地搜索与切换工程，URL ?project= 同步更新。
    const searchInput = projectRail(page).getByLabel("筛选工程");
    await searchInput.fill(betaSlug);
    const betaButton = projectRail(page).getByRole("button", { name: new RegExp(betaName) });
    await expect(betaButton).toBeVisible();
    await expect(
      projectRail(page).getByRole("button", { name: new RegExp(alphaName) }),
    ).toHaveCount(0);
    await betaButton.click();
    await expect(page).toHaveURL(new RegExp(`/dev\\?project=${beta.id}$`), { timeout: 15_000 });
    await expect(focusHeader(page)).toContainText(betaName, { timeout: 15_000 });
    await projectRail(page).getByRole("button", { name: "清空搜索" }).click();

    // 8. DW-07：携带不存在 UUID 打开 /dev?project=... 静默回落首项且不报 404。
    const ghostId = "00000000-0000-4000-8000-000000000000";
    await page.goto(`/dev?project=${ghostId}`);
    await expect(page.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page).not.toHaveURL(new RegExp(ghostId), { timeout: 15_000 });
    await expect(focusHeader(page)).toBeVisible();

    // 9. DW-15：页头新建工程，自动选中并聚焦新工程。
    await page.getByRole("button", { name: "新建工程" }).first().click();
    const dialog = page.getByRole("dialog", { name: "新建工程" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("短名", { exact: true }).fill(createdSlug);
    await dialog.getByLabel("显示名", { exact: true }).fill(createdName);
    await dialog.getByRole("button", { name: "创建", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(focusHeader(page)).toContainText(createdName, { timeout: 15_000 });
    await expect(page).toHaveURL(/\/dev\?project=[0-9a-f-]{36}$/);

    // 10. DW-17 & DW-18：深色模式 .dark 与 430px 窄屏零横向溢出。
    await page.getByRole("button", { name: /主题：/ }).click();
    await page.getByRole("menuitemradio", { name: "深色" }).click();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);

    await page.setViewportSize({ width: 430, height: 860 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    await expectFitsHorizontally(page);
    await focusQueue(page).getByRole("button", { name: "快速入队" }).click();
    await expectFitsHorizontally(page);

    clean();
  });

  test("普通用户零 /feedback/counts 请求；faceMode=prod 侧栏无工作台且直访 /dev 落 /apps 零开发请求", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);

    const retry = String(test.info().retry);
    const username = `e2e_dw_user_${stamp}_${retry}`;
    const password = "dw-user-password-1";

    // 新建独立普通账号（绝不修改 ACCOUNTS.other）及它可见的隔离工程。
    const madeUser = await page.request.post("/api/v1/users", { data: { username, password } });
    expect(madeUser.status()).toBe(201);
    const userId = ((await madeUser.json()) as { account: { id: string } }).account.id;
    const proj = await ensureProject(
      page,
      `dw-member-${stamp}-${retry}`,
      `普通成员工程 ${stamp}-${retry}`,
    );
    const madeGroup = await page.request.post("/api/v1/groups", {
      data: {
        name: `工作台普通组-${stamp}-${retry}`,
        memberIds: [userId],
      },
    });
    expect(madeGroup.status()).toBe(201);
    const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;
    const assigned = await page.request.put(`/api/v1/groups/${groupId}/projects`, {
      data: { projectIds: [proj.id] },
    });
    expect(assigned.status()).toBe(200);
    cleanAdmin();

    const contextOptions = baseURL === undefined ? {} : { baseURL };

    // A. 普通用户在 all 模式下访问 /dev：侧栏可见「工作台」，但零 /api/v1/feedback/counts 请求。
    const memberCtx = await browser.newContext(contextOptions);
    const memberPage = await memberCtx.newPage();
    const cleanMember = watchForMistakes(memberPage);
    const memberSent = recordRequests(memberPage);

    await signIn(memberPage, { username, password });
    await expect(
      mainNav(memberPage).getByRole("link", { name: "工作台", exact: true }),
    ).toBeVisible();
    await mainNav(memberPage).getByRole("link", { name: "工作台", exact: true }).click();
    await expect(memberPage.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(focusHeader(memberPage)).toContainText(proj.displayName, { timeout: 15_000 });
    await expect(memberPage.getByRole("region", { name: "全局态势" })).not.toContainText(
      "待分拣意见",
    );
    expect(
      memberSent.some((req) => req.url.includes("/api/v1/feedback/counts")),
      "普通用户不得发起 /api/v1/feedback/counts 请求",
    ).toBe(false);
    cleanMember();
    await memberCtx.close();

    // B. DW-03：NEXUS_FACE_MODE=prod 时侧栏无「工作台」，直访 /dev 立即落 /apps 且零开发面请求。
    const prodCtx = await browser.newContext(contextOptions);
    const prodPage = await prodCtx.newPage();
    const cleanProd = watchForMistakes(prodPage);
    await prodPage.route("**/api/v1/auth/oidc/status", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false, providerName: "SSO", faceMode: "prod" }),
      }),
    );

    const prodSent = recordRequests(prodPage);
    await prodPage.goto("/login");
    await fillLoginForm(prodPage, ACCOUNTS.main);
    await prodPage.getByRole("button", { name: "登录", exact: true }).click();
    await expect(prodPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
    await expect(mainNav(prodPage).getByRole("link", { name: "工作台", exact: true })).toHaveCount(
      0,
    );

    await prodPage.goto("/dev");
    await expect(prodPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
    await expect(prodPage.getByRole("heading", { level: 1, name: "应用大厅" })).toBeVisible({
      timeout: 15_000,
    });

    const devApiHit = prodSent.filter((req) =>
      /\/api\/v1\/(overview|bindings|previews)|\/api\/v1\/projects\/[^/]+\/(queue\/tasks|sandboxes|data-jobs|preview)/.test(
        req.url,
      ),
    );
    expect(devApiHit, "prod 模式直访 /dev 不得向开发面接口发任何请求").toEqual([]);

    cleanProd();
    await prodCtx.close();
  });
});
