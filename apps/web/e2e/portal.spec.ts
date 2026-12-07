// Portal end-to-end walkthrough (2026-12-07 W2-P2-FE, spec AP-12..AP-14):
// Covers: /prod zero-group warning + entry editing + 409 conflict + unpublish/two-step reset +
// backup placeholder slot + non-admin AdminRequired with zero admin requests; /apps card rendering +
// admin as-user preview cookie (nx_as_user=1) + forbidden=1 banner + /my-feedback?projectId=
// pre-selection + 500 refresh error preservation with requestId; faceMode="prod" root redirect and
// prod-only sidebar navigation; 430px narrow viewport horizontal fit. Zero native dialogs.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ACCOUNTS, type Credentials } from "./accounts.ts";
import {
  SKIP_LINKS,
  canReleaseOnce,
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  pushFiles,
  setFakeScript,
  startRelease,
  waitSettled,
} from "./deploy-kit.ts";
import { expectFitsHorizontally, recordRequests } from "./servers-kit.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);
const prodRowOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "生产应用清单" }).locator("li").filter({ hasText: needle });
const appCardOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "应用清单" }).locator("li").filter({ hasText: needle });
const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });

async function checkNarrowFit(page: Page): Promise<void> {
  await page.setViewportSize({ width: 430, height: 860 });
  await expect
    .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
      timeout: 10_000,
    })
    .toBeLessThanOrEqual(-240);
  await expectFitsHorizontally(page);
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function mockProdFace(page: Page, account: Credentials): Promise<void> {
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

test.describe("应用大厅（/apps）与生产管理台（/prod）", () => {
  test("部署上线、零组告警、入口编辑与两步重置、大厅预览、意见预选、非管理员挡板、500 保列表与 430px 适配", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(150_000);

    const cleanAdmin = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    await setFakeScript(null);

    const retry = String(test.info().retry);
    const username = `e2e_portal_${stamp}_${retry}`;
    const password = "portal-password-1";
    const alphaSlug = `portal-alpha-${stamp}-${retry}`;
    const alphaTitle = `大厅应用 ${stamp}-${retry}`;
    const betaTitle = `未部署应用 ${stamp}-${retry}`;
    const customSubpath = `portal-entry-${stamp}-${retry}`;
    const customDesc = `生产应用实时同步简介 ${stamp}-${retry}`;
    const finalDesc = `普通用户可见大厅简介 ${stamp}-${retry}`;

    // 1. 准备真实数据：新建独立普通账号（绝不改动 ACCOUNTS.other）、测试组、已部署 alpha 与未部署 beta。
    const madeUser = await page.request.post("/api/v1/users", { data: { username, password } });
    expect(madeUser.status()).toBe(201);
    const userId = ((await madeUser.json()) as { account: { id: string } }).account.id;

    const madeGroup = await page.request.post("/api/v1/groups", {
      data: { name: `门户测试组-${stamp}-${retry}`, memberIds: [userId] },
    });
    expect(madeGroup.status()).toBe(201);
    const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;

    const alpha = await ensureProject(page, alphaSlug, alphaTitle);
    await ensureProject(page, `portal-beta-${stamp}-${retry}`, betaTitle);
    await pushFiles(alpha.id, { "nexus.deploy.json": declaration() });
    const serverId = await ensureServer(
      page,
      `门户假机-${stamp}-${retry}`,
      `portal-${stamp}-${retry}.example.internal`,
    );
    const binding = await ensureBinding(page, alpha.id, serverId);
    await startRelease(page, binding.id);
    await waitSettled(page);

    // 2. 管理员进 /prod：快捷导航、备份运维面板、零组授权告警与未部署状态。
    await expect(mainNav(page).getByRole("link", { name: "应用大厅", exact: true })).toBeVisible();
    await mainNav(page).getByRole("link", { name: "生产管理台", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "生产管理台" })).toBeVisible({
      timeout: 15_000,
    });
    const shortcuts = page.getByRole("navigation", { name: "生产管理快捷导航" });
    for (const label of ["人员与并号", "用户组授权", "意见分拣", "数据地图", "平台设置"]) {
      await expect(shortcuts.getByRole("link", { name: new RegExp(label) })).toBeVisible();
    }
    const backupRegion = page.getByRole("region", { name: "备份运维" });
    await expect(backupRegion).toBeVisible();
    await expect(
      backupRegion.getByRole("button", { name: /立即备份全部|备份进行中…/ }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(backupRegion.getByText("平台本机快照（本机隔离）")).toBeVisible();

    const alphaRow = prodRowOf(page, alphaTitle);
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await expect(alphaRow.getByText("零组授权（普通用户不可见）")).toBeVisible();
    await expect(alphaRow.getByRole("link", { name: "前往用户组授权" })).toHaveAttribute(
      "href",
      "/groups",
    );
    await expect(alphaRow).toContainText(`/${alphaSlug}/`);

    const betaRow = prodRowOf(page, betaTitle);
    await expect(betaRow.getByText("未部署", { exact: true })).toBeVisible();
    await expect(betaRow.getByText("零组授权（普通用户不可见）")).toHaveCount(0);

    // 3. 编辑 alpha 入口：先验公网明文 http 拦截，再保存自定义子路径/图标/简介/排序。
    await alphaRow.getByRole("button", { name: "编辑入口" }).click();
    const editDialog = page.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
    await editDialog.getByLabel("入口模式", { exact: true }).selectOption("external");
    await editDialog.getByLabel("外部链接地址", { exact: true }).fill("http://app.example.com/");
    await editDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(editDialog.getByText(/公网地址必须使用 https:\/\//)).toBeVisible();

    await editDialog.getByLabel("入口模式", { exact: true }).selectOption("subpath");
    await editDialog.getByLabel("自定义子路径", { exact: true }).fill(customSubpath);
    await editDialog.getByLabel("应用图标", { exact: true }).selectOption("sparkles");
    await editDialog.getByLabel("应用简介", { exact: true }).fill(customDesc);
    await editDialog.getByLabel("排序权重", { exact: true }).fill("-5");
    await editDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(editDialog).toBeHidden({ timeout: 15_000 });
    await expect(alphaRow).toContainText(`/${customSubpath}/`);
    await expect(alphaRow).toContainText(customDesc);
    await expect(alphaRow).toContainText("排序 -5");

    // 4. 在 beta 复用相同子路径触发真实 409 portal_subpath_taken，常显于对话框内。
    await betaRow.getByRole("button", { name: "编辑入口" }).click();
    const betaDialog = page.getByRole("dialog", { name: `编辑入口 · ${betaTitle}` });
    await betaDialog.getByLabel("自定义子路径", { exact: true }).fill(customSubpath);
    await betaDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(betaDialog.getByRole("alert")).toContainText("子路径已被占用", {
      timeout: 15_000,
    });
    await betaDialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(betaDialog).toBeHidden();

    // 5. 授权 alpha 给测试组并刷新 /prod：零组授权告警消失；验证 /prod 430px 窄屏适配。
    expect(
      (
        await page.request.put(`/api/v1/groups/${groupId}/projects`, {
          data: { projectIds: [alpha.id] },
        })
      ).status(),
    ).toBe(200);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(alphaRow.getByText("零组授权（普通用户不可见）")).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(alphaRow).toContainText("已授权 1 个用户组");
    await checkNarrowFit(page);

    // 6. 管理员进 /apps：核对卡片、nx_as_user=1 预览 cookie 持久化与退出、forbidden=1 提示条与 430px。
    await page.getByRole("link", { name: "应用大厅", exact: true }).first().click();
    const adminCard = appCardOf(page, alphaTitle);
    await expect(adminCard).toBeVisible({ timeout: 15_000 });
    await expect(adminCard).toContainText(customDesc);
    const openLink = adminCard.getByRole("link", { name: "打开应用" });
    await expect(openLink).toHaveAttribute("href", `/${customSubpath}/`);
    await expect(openLink).toHaveAttribute("target", "_blank");
    await expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
    await expect(appCardOf(page, betaTitle)).toHaveCount(0);

    await page.getByRole("button", { name: "普通用户视角预览" }).click();
    await expect(page.getByText("当前正以普通用户视角预览托管应用")).toBeVisible();
    expect(await page.evaluate(() => document.cookie)).toContain("nx_as_user=1");
    await page.reload();
    await expect(page.getByText("当前正以普通用户视角预览托管应用")).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "退出预览", exact: true }).click();
    await expect(page.getByText("当前正以普通用户视角预览托管应用")).toHaveCount(0);
    expect(await page.evaluate(() => document.cookie)).not.toContain("nx_as_user=1");

    await page.goto("/apps?forbidden=1");
    await expect(page.getByText("没有访问权限", { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "知道了", exact: true }).click();
    await expect(page.getByText("没有访问权限", { exact: true })).toHaveCount(0);
    await checkNarrowFit(page);

    // 7. 下架隐藏 + 两步确认恢复默认。
    await page.goto("/prod");
    await expect(prodRowOf(page, alphaTitle)).toBeVisible({ timeout: 15_000 });
    await prodRowOf(page, alphaTitle).getByRole("button", { name: "编辑入口" }).click();
    const unpubDialog = page.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
    await unpubDialog.getByRole("switch", { name: /在大厅上架/ }).click();
    await unpubDialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(unpubDialog).toBeHidden({ timeout: 15_000 });

    await page.goto("/apps");
    await expect(page.getByRole("heading", { level: 1, name: "应用大厅" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(appCardOf(page, alphaTitle)).toHaveCount(0);

    await page.goto("/prod");
    await prodRowOf(page, alphaTitle).getByRole("button", { name: "编辑入口" }).click();
    const resetDialog = page.getByRole("dialog", { name: `编辑入口 · ${alphaTitle}` });
    await resetDialog.getByRole("button", { name: "恢复默认", exact: true }).click();
    await resetDialog.getByRole("button", { name: /确认恢复默认/ }).click();
    await expect(resetDialog).toBeHidden({ timeout: 15_000 });
    await expect(prodRowOf(page, alphaTitle)).toContainText(`/${alphaSlug}/`, { timeout: 15_000 });
    await expect(prodRowOf(page, alphaTitle).getByText("已上架", { exact: true })).toBeVisible();

    expect(
      (
        await page.request.put(`/api/v1/portal/admin/apps/${alpha.id}`, {
          data: {
            entryMode: "subpath",
            subpath: "",
            externalUrl: "",
            icon: "app-window",
            description: finalDesc,
            published: true,
            sortOrder: 0,
          },
        })
      ).status(),
    ).toBe(200);

    // 8. 普通用户视角：无管理控件、500 保已有卡片带 requestId、点「提意见」预选工程、/prod 挡板零管理请求。
    const userCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      const sent = recordRequests(userPage);

      await signIn(userPage, { username, password });
      await expect(
        mainNav(userPage).getByRole("link", { name: "应用大厅", exact: true }),
      ).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        mainNav(userPage).getByRole("link", { name: "生产管理台", exact: true }),
      ).toHaveCount(0);

      await mainNav(userPage).getByRole("link", { name: "应用大厅", exact: true }).click();
      await expect(userPage.getByRole("button", { name: /普通用户视角预览/ })).toHaveCount(0);
      await expect(userPage.getByRole("link", { name: "生产管理台" })).toHaveCount(0);

      const userCard = appCardOf(userPage, alphaTitle);
      await expect(userCard).toBeVisible({ timeout: 15_000 });
      await expect(userCard).toContainText(finalDesc);

      const appsRoute = /\/api\/v1\/portal\/apps$/;
      await userPage.route(appsRoute, (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "internal_error",
              message: "模拟大厅故障",
              requestId: "req-portal-apps-500",
            },
          }),
        }),
      );
      await userPage.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(userPage.getByText("应用清单拉取失败")).toBeVisible({ timeout: 15_000 });
      await expect(userPage.getByText("请求号 req-portal-apps-500")).toBeVisible();
      await expect(userCard).toBeVisible();
      await expect(userPage.getByText("还没有可用的应用")).toHaveCount(0);
      await userPage.unroute(appsRoute);
      await userPage.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(userPage.getByText("应用清单拉取失败")).toHaveCount(0, { timeout: 15_000 });

      await checkNarrowFit(userPage);

      await userCard.getByRole("link", { name: "提意见" }).click();
      await expect(userPage).toHaveURL(new RegExp(`/my-feedback\\?projectId=${alpha.id}$`), {
        timeout: 15_000,
      });
      await expect(userPage.getByLabel("工程", { exact: true })).toHaveValue(alpha.id, {
        timeout: 15_000,
      });

      await userPage.goto("/my-feedback?projectId=00000000-0000-4000-8000-000000000000");
      await expect(userPage.getByRole("heading", { level: 1, name: "我的意见" })).toBeVisible({
        timeout: 15_000,
      });
      await expect(userPage.getByLabel("工程", { exact: true })).toHaveValue("");

      const beforeProd = sent.length;
      await userPage.goto("/prod");
      await expect(userPage.getByText("需要管理员", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      expect(
        sent.slice(beforeProd).filter((req) => req.url.includes("/api/v1/portal/admin")),
      ).toEqual([]);
      cleanUser();
    } finally {
      await userCtx.close();
    }
    cleanAdmin();
  });

  test("faceMode=prod：根路径 / 自动重定向到 /apps，且侧栏按角色仅展示生产面菜单（AP-12）", async ({
    browser,
    page,
    baseURL,
  }) => {
    const cleanAdmin = watchForMistakes(page);
    await mockProdFace(page, ACCOUNTS.main);
    await page.goto("/");
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });

    const adminNav = mainNav(page);
    for (const label of [
      "应用大厅",
      "我的意见",
      "生产管理台",
      "人员",
      "用户组",
      "数据地图",
      "设置",
    ]) {
      await expect(adminNav.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
    await expect(adminNav.getByRole("link", { name: /^意见/ })).toBeVisible();
    for (const hidden of ["系统状态", "工程", "会话", "服务器", "回执"]) {
      await expect(adminNav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);
    }

    const userCtx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
    try {
      const userPage = await userCtx.newPage();
      const cleanUser = watchForMistakes(userPage);
      await mockProdFace(userPage, ACCOUNTS.other);
      const userNav = mainNav(userPage);
      await expect(userNav.getByRole("link", { name: "应用大厅", exact: true })).toBeVisible();
      await expect(userNav.getByRole("link", { name: "我的意见", exact: true })).toBeVisible();
      for (const hidden of [
        "系统状态",
        "生产管理台",
        "工程",
        "会话",
        "服务器",
        "回执",
        "人员",
        "用户组",
        "数据地图",
        "设置",
      ]) {
        await expect(userNav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);
      }
      await expect(userNav.getByText("管理", { exact: true })).toHaveCount(0);
      cleanUser();
    } finally {
      await userCtx.close();
    }
    cleanAdmin();
  });
});
