// Developer workbench (/dev) end-to-end walkthrough (2026-12-07 DW-01..DW-18; 2026-12-10 T-0114 E2E-1 & E2E-2):
// Concurrency-safe: creates isolated timestamped projects & non-admin user; never touches global default
// assistant, ACCOUNTS.other, or setFakeScript. Covers E2E-1 (prod faceMode redirect to /apps with 0 dev API
// requests) and E2E-2 (login roundtrip, sidebar placement, anti-N+1, ProjectRail health/active cues, search &
// filter, <768px 430×932 collapsed single-line switcher with auto-collapse on select, BatchDispatchSlot,
// partial 500 fault isolation, header create-project, .dark theme, and non-admin 0 feedback/counts).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });
const projectRail = (page: Page): Locator => page.getByRole("region", { name: "工程切换轨" });
const focusHeader = (page: Page): Locator => page.getByRole("region", { name: "选中工程抬头" });
const workstationList = (page: Page): Locator => page.getByRole("list", { name: "施工工位列表" });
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

test.describe("新一代开发工作台（/dev，E2E-1 & E2E-2）", () => {
  test("E2E-2：登录回跳、防 N+1、左轨灯号与搜索、批量派单、局部 500 隔离、新建工程、深色及 430×932 折叠轨自动收起", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const clean = watchForMistakes(page);
    const retry = String(test.info().retry);

    await signIn(page, ACCOUNTS.main);
    const alpha = await ensureProject(
      page,
      `dw-alpha-${stamp}-${retry}`,
      `工作台甲 ${stamp}-${retry}`,
    );
    const beta = await ensureProject(
      page,
      `dw-beta-${stamp}-${retry}`,
      `工作台乙 ${stamp}-${retry}`,
    );
    const gamma = await ensureProject(
      page,
      `dw-gamma-${stamp}-${retry}`,
      `工作台丙 ${stamp}-${retry}`,
    );

    const boxTask = `dw-box-${retry}`;
    const madeBox = await page.request.post(`/api/v1/projects/${alpha.id}/sandboxes`, {
      data: { task: boxTask },
    });
    expect([200, 201]).toContain(madeBox.status());

    // 1. 根路由保持「系统状态」，侧栏「开发」组首位为「工作台」。
    await expect(page.getByRole("heading", { level: 1, name: "系统状态" })).toBeVisible();
    const devLinks = mainNav(page)
      .locator("div")
      .filter({ has: page.getByText("开发", { exact: true }) })
      .getByRole("link");
    await expect(devLinks.first()).toHaveText("工作台");

    // 2. 登出后直访 /dev?project=<alpha.id>&channel=build，登录回跳保留深链参数。
    await page.request.post("/api/v1/auth/logout");
    await page.goto(`/dev?project=${alpha.id}&channel=build`);
    await expect(page).toHaveURL(/\/login\?/, { timeout: 15_000 });
    await fillLoginForm(page, ACCOUNTS.main);

    const sentAfterLogin = recordRequests(page);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/dev\\?project=${alpha.id}&channel=build$`), {
      timeout: 15_000,
    });
    await expect(page.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });

    // 3. 防 N+1、预览面板同屏挂载、左轨灯号与紧凑沙盒徽标。
    await expect(focusHeader(page)).toContainText(alpha.displayName, { timeout: 15_000 });
    await expect(workstationList(page)).toContainText(boxTask, { timeout: 15_000 });
    await expect(page.getByRole("region", { name: "开发预览" })).toContainText("已停止", {
      timeout: 15_000,
    });
    await expect(projectRail(page)).toContainText("沙盒 1");

    const focusUrls = sentAfterLogin.map((req) => req.url);
    for (const suffix of ["/sessions", "/queue/tasks", "/sandboxes", "/data-jobs", "/preview"]) {
      expect(focusUrls.some((u) => u.includes(`/api/v1/projects/${alpha.id}${suffix}`))).toBe(true);
      expect(focusUrls.some((u) => u.includes(`/api/v1/projects/${beta.id}${suffix}`))).toBe(false);
      expect(focusUrls.some((u) => u.includes(`/api/v1/projects/${gamma.id}${suffix}`))).toBe(
        false,
      );
    }
    expect(focusUrls.some((u) => u.includes("/batch-dispatch"))).toBe(false);

    // 4. 页头保留「批量派单」对话框入口，向当前聚焦工程一键派单并刷新进工位看板。
    const batchText = `工作台批派校验 ${stamp}-${retry}`;
    await page.getByRole("button", { name: "批量派单", exact: true }).click();
    const batchDialog = page.getByRole("dialog", { name: "批量派单" });
    await expect(batchDialog).toBeVisible();
    await batchDialog.getByLabel("任务说明").fill(batchText);
    await batchDialog.getByRole("button", { name: "派发到 1 个工程", exact: true }).click();
    await expect(batchDialog.getByText("已向 1 个工程派发任务")).toBeVisible({ timeout: 15_000 });
    await batchDialog.getByRole("button", { name: "关闭", exact: true }).last().click();
    await expect(batchDialog).toBeHidden();
    await expect(workstationList(page)).toContainText(batchText, { timeout: 15_000 });

    // 5. 局部 /api/v1/data-map 500 故障隔离：仅数据地图子区块常显带请求号 Notice，既有快照与主区不受影响。
    await expect(dataSection(page)).toContainText(/还没有绑定服务器|权威库/, { timeout: 15_000 });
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
    await expect(dataSection(page).getByRole("alert")).toContainText("req-dw-datamap-500", {
      timeout: 15_000,
    });
    await expect(dataSection(page)).toContainText(/还没有绑定服务器|权威库/);
    await page.unroute("**/api/v1/data-map");

    // 6. 左轨本地搜索切换工程 & 非法 UUID 静默回落首项 & 页头新建工程。
    await projectRail(page).getByLabel("筛选工程").fill(beta.slug);
    await projectRail(page)
      .getByRole("button", { name: new RegExp(beta.displayName) })
      .click();
    await expect(page).toHaveURL(new RegExp(`project=${beta.id}`), { timeout: 15_000 });
    await projectRail(page).getByRole("button", { name: "清空搜索" }).click();

    const ghostId = "00000000-0000-4000-8000-000000000000";
    await page.goto(`/dev?project=${ghostId}`);
    await expect(page).not.toHaveURL(new RegExp(ghostId), { timeout: 15_000 });

    const createdName = `工作台新建 ${stamp}-${retry}`;
    await page.getByRole("button", { name: "新建工程" }).first().click();
    const createDialog = page.getByRole("dialog", { name: "新建工程" });
    await createDialog.getByLabel("短名", { exact: true }).fill(`dw-new-${stamp}-${retry}`);
    await createDialog.getByLabel("显示名", { exact: true }).fill(createdName);
    await createDialog.getByRole("button", { name: "创建", exact: true }).click();
    await expect(createDialog).toBeHidden({ timeout: 20_000 });
    await expect(focusHeader(page)).toContainText(createdName, { timeout: 15_000 });

    // 7. 深色主题与 < 768px（430×932）折叠切换条：展开后点选工程自动收起，零横向滚动条。
    await page.getByRole("button", { name: /主题：/ }).click();
    await page.getByRole("menuitemradio", { name: "深色" }).click();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);

    await page.setViewportSize({ width: 430, height: 932 });
    await expect
      .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
        timeout: 10_000,
      })
      .toBeLessThanOrEqual(-240);
    const mobileToggle = projectRail(page).getByRole("button", { name: /切换工程/ });
    await expect(mobileToggle).toBeVisible();
    await expect(mobileToggle).toHaveAttribute("aria-expanded", "false");
    await expect(projectRail(page).getByRole("list", { name: "可见工程清单" })).toBeHidden();
    await expectFitsHorizontally(page);

    await mobileToggle.click();
    await expect(projectRail(page).getByRole("list", { name: "可见工程清单" })).toBeVisible();
    await projectRail(page).getByLabel("筛选工程").fill(alpha.slug);
    await projectRail(page)
      .getByRole("button", { name: new RegExp(alpha.displayName) })
      .click();
    await expect(projectRail(page).getByRole("list", { name: "可见工程清单" })).toBeHidden();
    await expect(focusHeader(page)).toContainText(alpha.displayName, { timeout: 15_000 });
    await expectFitsHorizontally(page);

    clean();
  });

  test("E2E-1：faceMode=prod 下直访 /dev?project=<id>&channel=build 立即落 /apps 且零开发请求；普通用户零 /feedback/counts", async ({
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
    const madeUser = await page.request.post("/api/v1/users", { data: { username, password } });
    expect(madeUser.status()).toBe(201);
    const userId = ((await madeUser.json()) as { account: { id: string } }).account.id;
    const proj = await ensureProject(
      page,
      `dw-member-${stamp}-${retry}`,
      `普通成员工程 ${stamp}-${retry}`,
    );
    const madeGroup = await page.request.post("/api/v1/groups", {
      data: { name: `工作台普通组-${stamp}-${retry}`, memberIds: [userId] },
    });
    expect(madeGroup.status()).toBe(201);
    const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;
    await page.request.put(`/api/v1/groups/${groupId}/projects`, {
      data: { projectIds: [proj.id] },
    });
    cleanAdmin();

    const contextOptions = baseURL === undefined ? {} : { baseURL };

    // A. 普通用户零 /api/v1/feedback/counts 请求。
    const memberCtx = await browser.newContext(contextOptions);
    const memberPage = await memberCtx.newPage();
    const cleanMember = watchForMistakes(memberPage);
    const memberSent = recordRequests(memberPage);
    await signIn(memberPage, { username, password });
    await mainNav(memberPage).getByRole("link", { name: "工作台", exact: true }).click();
    await expect(focusHeader(memberPage)).toContainText(proj.displayName, { timeout: 15_000 });
    expect(memberSent.some((req) => req.url.includes("/api/v1/feedback/counts"))).toBe(false);
    cleanMember();
    await memberCtx.close();

    // B. E2E-1：prod 模式下直访 /dev?project=<id>&channel=build 立即落 /apps，且开发面接口请求数为 0。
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

    await prodPage.goto(`/dev?project=${proj.id}&channel=build`);
    await expect(prodPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
    await expect(prodPage.getByRole("heading", { level: 1, name: "应用大厅" })).toBeVisible({
      timeout: 15_000,
    });

    const devApiHit = prodSent.filter((req) =>
      /\/api\/v1\/(overview|bindings|previews|sessions)|\/api\/v1\/projects\/[^/]+\/(sessions|queue|sandboxes|data-jobs|preview)/.test(
        req.url,
      ),
    );
    expect(devApiHit, "prod 模式直访 /dev 不得向开发面接口发任何请求").toEqual([]);
    cleanProd();
    await prodCtx.close();
  });
});
