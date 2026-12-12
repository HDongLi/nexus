// Wave 6 Three Isolated Workspaces E2E acceptance suite (2026-12-12 T-0132, spec AP-12..AP-13, design.md §5.2):
// 1. Root `/` deterministic routing across `all`/`prod`/`dev` + `/system` standalone console route & `prod` guard.
// 2. Portal `/apps` zero management pollution (even for system admin: strictly 2 mainNav items, 0 switcher, 0 badge
//    polling) + `/apps?open=<id>` dynamic `应用列表` stage return link.
// 3. Same-origin `_blank` workspace launchers: Portal -> Workbench (`/dev`, `nexus · 开发者`, 6 items), System Admin
//    Console (`/cybernetics`, `nexus · 平台控制台`, 5+7 items), Project Admin Console (`/projects`, 4 items, 0 403s),
//    and Server Console (`/prod`).
// 4. `prod` cross-face SSO synchronous user-gesture blank tab (`nextPath: "/cybernetics"` / `"/projects"`) + `403`
//    auto-close of blank popup (0 orphan tab) with standing `<aside>` error Notice carrying `requestId`.
// 5. In-page cross-shell deep links (`/apps` create project -> `/dev?project=<id>`; card entry settings -> `/prod?project=<id>`).
// 6. `430×932` narrow drawer expanded zero horizontal overflow across all three workspace shells + `_blank` auto-close.
import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "./accounts.ts";
import { SKIP_LINKS, canReleaseOnce } from "./deploy-kit.ts";
import { appCardOf, createAndDeployPortalProject } from "./portal-e2e-kit.ts";
import { recordRequests } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import {
  assertBridgeSsoNewTabSuccess,
  assertNarrowDrawerOpenZeroOverflow,
  assertSystemAdminPortalBlankLaunchers,
  clickLauncherAndOpenNewTab,
  expectSidebarBrand,
  launchersRegion,
  mainNav,
  openFaceContextAndSignIn,
  sidebarAside,
} from "./three-isolated-workspaces-kit.ts";
import { createTestUser } from "./two-tier-admin-kit.ts";
import { watchForMistakes } from "./watch.ts";

const stamp = Date.now().toString(36);

test.describe("前端三界面彻底分离与跨区新标签跳板专项验收（T-0132）", () => {
  test("三部署面 / 确定性分流与 /system 独立迁址及 prod 面零探针守卫", async ({
    browser,
    page,
    baseURL,
  }) => {
    const cleanAll = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    await page.goto("/");
    await expect(page).toHaveURL(/\/apps$/);
    await expectSidebarBrand(page, "nexus");

    await page.goto("/system");
    await expect(page).toHaveTitle("系统状态 · nexus");
    await expectSidebarBrand(page, "nexus · 平台控制台");
    await expect(mainNav(page).getByRole("link", { name: "系统状态", exact: true })).toHaveClass(
      /bg-fill-strong/,
    );
    await expect(page.getByRole("region", { name: "健康状态" }).locator("dd").first()).toHaveText(
      "正常",
      { timeout: 15_000 },
    );
    await expect(page.getByRole("region", { name: "启动信息" }).locator("dd").nth(1)).toHaveText(
      /^[0-9a-f-]{36}$/,
    );
    cleanAll();

    const devActor = await openFaceContextAndSignIn(browser, baseURL, "dev", ACCOUNTS.main);
    const prodActor = await openFaceContextAndSignIn(browser, baseURL, "prod", ACCOUNTS.main);
    try {
      await devActor.page.goto("/");
      await expect(devActor.page).toHaveURL(/\/dev$/);
      await expectSidebarBrand(devActor.page, "nexus · 开发者");
      await devActor.page.goto("/system");
      await expectSidebarBrand(devActor.page, "nexus · 平台控制台");
      await expect(
        devActor.page.getByRole("heading", { level: 1, name: "系统状态" }),
      ).toBeVisible();

      await prodActor.page.goto("/");
      await expect(prodActor.page).toHaveURL(/\/apps$/);
      await expectSidebarBrand(prodActor.page, "nexus");
      const prodReqs = recordRequests(prodActor.page);
      await prodActor.page.goto("/system");
      await expect(prodActor.page).toHaveURL(/\/apps$/, { timeout: 15_000 });
      expect(prodReqs.filter((r) => /\/api\/v1\/system\/(health|info)/.test(r.url))).toEqual([]);
    } finally {
      devActor.clean();
      prodActor.clean();
      await devActor.ctx.close();
      await prodActor.ctx.close();
    }
  });

  test("门户零管理污染、?open= 舞台动态退回、_blank 跨工作区四路跳板、页内深链切壳层与 430×932 窄屏抽屉零溢出", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.skip(!canReleaseOnce, SKIP_LINKS);
    test.setTimeout(180_000);

    const cleanAdmin = watchForMistakes(page);
    const portalSent = recordRequests(page);
    await signIn(page, ACCOUNTS.main);

    // 场景 ②：系统管理员在 /apps 门户壳层下主导航亦严格仅 2 项，零切换器、零页头重复按钮、零管理角标轮询。
    await expectSidebarBrand(page, "nexus");
    await expect(page.getByRole("group", { name: "导航视角" })).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("nexus.nav.perspective"))).toBe(null);
    await expect(page.locator("header").getByRole("link", { name: "生产管理台" })).toHaveCount(0);
    await expect(mainNav(page).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);
    expect(
      portalSent.filter((r) => /\/api\/v1\/(cybernetics|feedback\/counts|ai-gateway)/.test(r.url)),
    ).toEqual([]);

    const tag = `${stamp}-${String(test.info().retry)}`;
    const appSlug = `w6-app-${tag}`;
    const appTitle = `三工作区门户应用 ${tag}`;
    const appProj = await createAndDeployPortalProject(page, appSlug, appTitle, tag);
    await page.route(`**/${appSlug}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: '<!doctype html><html lang="zh-CN"><body><p>舞台运行中</p></body></html>',
      }),
    );

    await page.goto("/apps");
    await appCardOf(page, appTitle).getByRole("link", { name: "打开应用" }).click();
    await expect(page).toHaveURL(new RegExp(`/apps\\?open=${appProj.id}$`));
    await expect(mainNav(page).getByRole("link")).toHaveText(["应用列表", "我的意见"]);
    const stageBackLink = mainNav(page).getByRole("link", { name: "应用列表", exact: true });
    await expect(stageBackLink).toHaveClass(/bg-fill-strong/);
    await stageBackLink.click();
    await expect(page).toHaveURL(/\/apps$/);
    await expect(mainNav(page).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);

    // 场景 ③：all 同源模式下从门户通过 _blank 打开工作台（6 项）、超管控制台（6+7 项）、服务器控制台与工程管理员控制台（5 项零 403）。
    await assertSystemAdminPortalBlankLaunchers(page);

    const projAdminUser = await createTestUser(page, `w6_pa_${tag}`, `工程管理员 ${tag}`);
    const paActor = await openFaceContextAndSignIn(browser, baseURL, "all", projAdminUser);
    try {
      const created = await paActor.page.request.post("/api/v1/projects", {
        data: { slug: `w6-pa-proj-${tag}`, displayName: `所辖工程 ${tag}` },
      });
      expect(created.status()).toBe(201);
      await paActor.page.reload();
      await expect(mainNav(paActor.page).getByRole("link")).toHaveText(["应用大厅", "我的意见"]);

      const paConsole = await clickLauncherAndOpenNewTab(paActor.page, "开发者控制台");
      try {
        await expect(paConsole.tab).toHaveURL(/\/projects$/);
        await expectSidebarBrand(paConsole.tab, "nexus · 平台控制台");
        await expect(mainNav(paConsole.tab).getByRole("link")).toHaveText([
          "组织拓扑",
          "企业本体",
          "生产管理台",
          "工程",
          "服务器",
        ]);
      } finally {
        await paConsole.closeTab();
      }
      expect(paActor.errors403, "工程管理员跨壳层零 403 请求").toEqual([]);
    } finally {
      paActor.clean();
      await paActor.ctx.close();
    }

    // 场景 ⑤：/apps 新建我的工程 -> /dev?project=<id> 与卡片入口设置 -> /prod?project=<id> 页内深链自动切换壳层。
    const newToolTitle = `深链新建工程 ${tag}`;
    await page.getByRole("button", { name: "新建我的工程" }).click();
    const createDlg = page.getByRole("dialog", { name: "新建工程" });
    await createDlg.getByLabel("短名", { exact: true }).fill(`w6-deep-${tag}`);
    await createDlg.getByLabel("显示名", { exact: true }).fill(newToolTitle);
    await createDlg.getByRole("button", { name: "创建", exact: true }).click();
    await expect(page).toHaveURL(/\/dev\?project=[0-9a-f-]{36}$/, { timeout: 30_000 });
    await expectSidebarBrand(page, "nexus · 开发者");
    await expect(mainNav(page).getByRole("link")).toHaveCount(6);

    await page.goto("/apps");
    await expectSidebarBrand(page, "nexus");
    await appCardOf(page, appTitle).getByRole("link", { name: "入口设置" }).click();
    await expect(page).toHaveURL(new RegExp(`/prod\\?project=${appProj.id}$`));
    await expectSidebarBrand(page, "nexus · 平台控制台");
    await expect(mainNav(page).getByRole("link")).toHaveCount(13);
    await page
      .getByRole("dialog", { name: `访问授权 · ${appTitle}` })
      .getByRole("button", { name: "取消", exact: true })
      .click();

    // 场景 ⑥：三套壳层在 430×932 窄屏抽屉展开下均零横向溢出，且点同源 _blank 跳板自动收起抽屉。
    await assertNarrowDrawerOpenZeroOverflow(page, "/apps", "nexus");
    await assertNarrowDrawerOpenZeroOverflow(page, "/dev", "nexus · 开发者");
    await assertNarrowDrawerOpenZeroOverflow(page, "/cybernetics", "nexus · 平台控制台");
    await assertNarrowDrawerOpenZeroOverflow(page, "/prod", "nexus · 平台控制台");

    await page.goto("/apps");
    await page.locator('header button[aria-expanded="false"]').first().click();
    const backdrop = page.locator('button[aria-label="收起导航"]:not([aria-expanded])');
    await expect(backdrop).toBeVisible();
    const narrowTab = await clickLauncherAndOpenNewTab(page, "开发者工作台");
    await narrowTab.closeTab();
    await expect(backdrop).toHaveCount(0);
    cleanAdmin();
  });

  test("prod 跨面单点换票同步手势开新标签（携带 /cybernetics 或 /projects）与 403 自动关窗常显 requestId", async ({
    browser,
    page,
    baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("缺少 baseURL");
    const baseOrigin = new URL(baseURL).origin;

    const cleanSeed = watchForMistakes(page);
    await signIn(page, ACCOUNTS.main);
    const tag = `br-${stamp}-${String(test.info().retry)}`;
    const paUser = await createTestUser(page, `w6_br_pa_${tag}`, `跨面工程主管 ${tag}`);
    const paSeed = await openFaceContextAndSignIn(browser, baseURL, "all", paUser);
    try {
      const madeProj = await paSeed.page.request.post("/api/v1/projects", {
        data: { slug: `w6-br-proj-${tag}`, displayName: `跨面管辖工程 ${tag}` },
      });
      expect(madeProj.status()).toBe(201);
    } finally {
      paSeed.clean();
      await paSeed.ctx.close();
    }
    cleanSeed();

    const sysProd = await openFaceContextAndSignIn(browser, baseURL, "prod", ACCOUNTS.main, true);
    const paProd = await openFaceContextAndSignIn(browser, baseURL, "prod", paUser, true);
    try {
      await assertBridgeSsoNewTabSuccess(sysProd.page, baseOrigin, "开发者控制台", "/cybernetics");
      await assertBridgeSsoNewTabSuccess(paProd.page, baseOrigin, "开发者控制台", "/projects");

      // sso-tickets 返回 403 时：同步打开的 about:blank 新标签被立即 close() 不留孤儿页，侧栏常显带 requestId 的错误。
      await sysProd.ctx.route("**/api/v1/bridge/sso-tickets", (route) =>
        route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "bridge_account_conflict",
              message: "conflict",
              requestId: "req-w6-sso-403",
            },
          }),
        }),
      );
      const failedPopupPromise = sysProd.ctx.waitForEvent("page");
      await launchersRegion(sysProd.page)
        .getByRole("button", { name: "开发者控制台", exact: true })
        .click();
      const failedPopup = await failedPopupPromise;
      await expect.poll(() => failedPopup.isClosed(), { timeout: 15_000 }).toBe(true);
      expect(sysProd.ctx.pages()).toEqual([sysProd.page]);

      const asideAlert = sidebarAside(sysProd.page).getByRole("alert");
      await expect(asideAlert).toContainText("同名账号冲突，已拒绝免密跳转");
      await expect(asideAlert).toContainText("请求号 req-w6-sso-403");
    } finally {
      sysProd.clean();
      paProd.clean();
      await sysProd.ctx.close();
      await paProd.ctx.close();
    }
  });
});
