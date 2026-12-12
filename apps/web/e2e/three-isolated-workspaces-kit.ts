import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { Credentials } from "./accounts.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { fillLoginForm } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

/**
 * Wave 6 前端三界面物理隔离与跨面同步手势开新标签端到端验收辅助套件
 * （2026-12-12 T-0132，设计 §5.2；单文件严格 ≤ 300 行）。
 */

export const sidebarAside = (page: Page): Locator => page.locator("aside").first();
export const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });
export const launchersRegion = (page: Page): Locator =>
  page.getByRole("region", { name: "工作区入口" });
export const launchersNav = (page: Page): Locator =>
  launchersRegion(page).getByRole("navigation", { name: "跨工作区跳转" });

/** 读取当前侧栏顶部品牌区精确文本（排除右侧主题切换按钮）。 */
export async function expectSidebarBrand(page: Page, expected: string): Promise<void> {
  const brandSpan = sidebarAside(page).locator("span.font-semibold").first();
  await expect(brandSpan).toHaveText(expected, { timeout: 15_000 });
}

/** 在指定 BrowserContext 上拦截部署面状态并完成口令登录。 */
export async function openFaceContextAndSignIn(
  browser: Browser,
  baseURL: string | undefined,
  faceMode: "all" | "prod" | "dev",
  account: Credentials,
  enableProdBridge = false,
): Promise<{
  ctx: BrowserContext;
  page: Page;
  errors403: string[];
  clean: () => void;
}> {
  const ctx = await browser.newContext(
    baseURL === undefined
      ? { viewport: { width: 1280, height: 800 } }
      : { baseURL, viewport: { width: 1280, height: 800 } },
  );
  const errors403: string[] = [];
  ctx.on("response", (res) => {
    if (res.status() === 403 && res.url().includes("/api/v1/")) {
      errors403.push(res.url());
    }
  });

  if (faceMode !== "all") {
    await ctx.route("**/api/v1/auth/oidc/status", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: false, providerName: "SSO", faceMode }),
      }),
    );
  }
  if (enableProdBridge && baseURL !== undefined) {
    const origin = new URL(baseURL).origin;
    await ctx.route("**/api/v1/bridge/status", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          mode: "prod",
          nodeId: "prod-w6-e2e",
          targetDevOrigin: origin,
          outboxPending: 0,
          outboxFailed: 0,
        }),
      }),
    );
  }

  const page = await ctx.newPage();
  const clean = watchForMistakes(page);
  await page.goto("/login");
  await fillLoginForm(page, account);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  if (faceMode === "dev") {
    await expect(page).toHaveURL(/\/dev(\?|$)/, { timeout: 15_000 });
  } else {
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
  }
  await page.getByRole("button", { name: new RegExp(account.username) }).waitFor();
  return { ctx, page, errors403, clean };
}

/** 点击同源 `_blank` 工作区跳板并返回新打开的标签页句柄与错误守卫。 */
export async function clickLauncherAndOpenNewTab(
  sourcePage: Page,
  launcherLabel: "开发者工作台" | "开发者控制台" | "服务器控制台" | "应用门户",
): Promise<{ tab: Page; closeTab: () => Promise<void> }> {
  const link = launchersNav(sourcePage).getByRole("link", { name: launcherLabel, exact: true });
  await expect(link).toHaveAttribute("target", "_blank");
  expect(await link.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
  expect(await link.evaluate((el) => el.hasAttribute("style"))).toBe(false);

  const popupPromise = sourcePage.context().waitForEvent("page");
  await link.click();
  const tab = await popupPromise;
  const cleanTab = watchForMistakes(tab);
  await tab.waitForLoadState("domcontentloaded");
  return {
    tab,
    closeTab: async () => {
      cleanTab();
      if (!tab.isClosed()) await tab.close();
    },
  };
}

/** 验证跨面单点换票同步手势开新标签（201 成功替换地址 + opener 置空）。 */
export async function assertBridgeSsoNewTabSuccess(
  prodPage: Page,
  baseOrigin: string,
  buttonLabel: "开发者工作台" | "开发者控制台",
  expectedNextPath: "/dev" | "/cybernetics" | "/projects",
): Promise<void> {
  const recordedNextPaths: string[] = [];
  await prodPage.context().route("**/api/v1/bridge/sso-tickets", (route) => {
    const body = route.request().postDataJSON() as { nextPath?: string };
    if (body.nextPath !== undefined) recordedNextPaths.push(body.nextPath);
    return route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        redirectUrl: `${baseOrigin}/bridge/login`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
  });

  const popupPromise = prodPage.context().waitForEvent("page");
  await launchersRegion(prodPage).getByRole("button", { name: buttonLabel, exact: true }).click();
  const popup = await popupPromise;
  const cleanPopup = watchForMistakes(popup);
  try {
    await expect(popup).toHaveURL(`${baseOrigin}/bridge/login`, { timeout: 15_000 });
    expect(recordedNextPaths).toEqual([expectedNextPath]);
    expect(await popup.evaluate(() => window.opener === null)).toBe(true);
  } finally {
    cleanPopup();
    if (!popup.isClosed()) await popup.close();
    await prodPage.context().unroute("**/api/v1/bridge/sso-tickets");
  }
}

/** 验证 430×932 窄屏下抽屉收起与展开双态均零横向溢出、零内部控件越界。 */
export async function assertNarrowDrawerOpenZeroOverflow(
  page: Page,
  routePath: string,
  expectedBrand: string,
): Promise<void> {
  await page.setViewportSize({ width: 430, height: 932 });
  await page.goto(routePath);
  await expectSidebarBrand(page, expectedBrand);

  const aside = sidebarAside(page);
  await expect
    .poll(async () => (await aside.boundingBox())?.x ?? 0, { timeout: 10_000 })
    .toBeLessThanOrEqual(-240);
  await expectFitsHorizontally(page);

  const navToggle = page.locator('header button[aria-expanded="false"]').first();
  await navToggle.click();
  const backdrop = page.locator('button[aria-label="收起导航"]:not([aria-expanded])');
  await expect(backdrop).toBeVisible();
  await expect
    .poll(async () => (await aside.boundingBox())?.x ?? -240, { timeout: 5_000 })
    .toBeGreaterThanOrEqual(0);
  await expect(mainNav(page)).toBeInViewport();

  const drawerGeometry = await page.evaluate(() => {
    const docOk = document.documentElement.scrollWidth <= document.documentElement.clientWidth;
    const el = document.querySelector("aside");
    if (el === null) return { docOk, asideOk: false, childrenFit: false };
    const asideRect = el.getBoundingClientRect();
    const asideOk = el.scrollWidth <= el.clientWidth && asideRect.right <= window.innerWidth;
    const controls = [...el.querySelectorAll("a, button")];
    const childrenFit = controls.every(
      (ctrl) => ctrl.getBoundingClientRect().right <= asideRect.right + 1,
    );
    return { docOk, asideOk, childrenFit };
  });
  expect(drawerGeometry, `${routePath} 430×932 抽屉展开态零横向溢出`).toEqual({
    docOk: true,
    asideOk: true,
    childrenFit: true,
  });

  await page.keyboard.press("Escape");
  await expect(backdrop).toHaveCount(0);
}

/** 验证系统管理员在 all 同源门户下分别通过 _blank 新标签打开工作台、平台控制台与服务器控制台。 */
export async function assertSystemAdminPortalBlankLaunchers(portalPage: Page): Promise<void> {
  await expect(launchersRegion(portalPage)).toContainText("开发面");
  await expect(launchersRegion(portalPage)).toContainText("生产面");

  const wb = await clickLauncherAndOpenNewTab(portalPage, "开发者工作台");
  try {
    await expect(wb.tab).toHaveURL(/\/dev$/);
    await expectSidebarBrand(wb.tab, "nexus · 开发者");
    await expect(mainNav(wb.tab).getByRole("link")).toHaveCount(6);
    await expect(mainNav(wb.tab).getByRole("link").first()).toHaveText("工作台");
    await expect(
      launchersNav(wb.tab).getByRole("link", { name: "应用门户", exact: true }),
    ).toHaveAttribute("href", "/apps");
  } finally {
    await wb.closeTab();
  }

  const sysConsole = await clickLauncherAndOpenNewTab(portalPage, "开发者控制台");
  try {
    await expect(sysConsole.tab).toHaveURL(/\/cybernetics$/);
    await expectSidebarBrand(sysConsole.tab, "nexus · 平台控制台");
    await expect(mainNav(sysConsole.tab)).toContainText("智能治理");
    await expect(mainNav(sysConsole.tab)).toContainText("资源与身份");
    const sections = mainNav(sysConsole.tab).locator(":scope > div");
    await expect(sections).toHaveCount(2);
    await expect(sections.nth(0).getByRole("link")).toHaveCount(5);
    await expect(sections.nth(1).getByRole("link")).toHaveCount(7);
    await expect(
      launchersNav(sysConsole.tab).getByRole("link", { name: "开发者工作台", exact: true }),
    ).toHaveAttribute("href", "/dev");
  } finally {
    await sysConsole.closeTab();
  }

  const prodConsole = await clickLauncherAndOpenNewTab(portalPage, "服务器控制台");
  try {
    await expect(prodConsole.tab).toHaveURL(/\/prod$/);
    await expectSidebarBrand(prodConsole.tab, "nexus · 平台控制台");
    await expect(
      prodConsole.tab.getByRole("heading", { level: 1, name: "生产管理台" }),
    ).toBeVisible();
  } finally {
    await prodConsole.closeTab();
  }
}
