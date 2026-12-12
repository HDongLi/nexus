import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { Credentials } from "./accounts.ts";
import {
  declaration,
  ensureBinding,
  ensureProject,
  ensureServer,
  pushFiles,
  startRelease,
  waitRelease,
} from "./deploy-kit.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { fillLoginForm, signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

export const prodRowOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "生产应用清单" }).locator("li").filter({ hasText: needle });
export const appCardOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "应用清单" }).locator("li").filter({ hasText: needle });
export const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });
export const workspaceLaunchersRegion = (page: Page): Locator =>
  page.getByRole("region", { name: "工作区入口" });

export async function checkNarrowFit(page: Page, height = 932): Promise<void> {
  await page.setViewportSize({ width: 430, height });
  await expect
    .poll(async () => (await page.locator("aside").first().boundingBox())?.x ?? 0, {
      timeout: 10_000,
    })
    .toBeLessThanOrEqual(-240);
  await expectFitsHorizontally(page);
  await page.setViewportSize({ width: 1280, height: 800 });
}

export async function mockFaceAndSignIn(
  page: Page,
  faceMode: "prod" | "dev" | "all",
  account: Credentials,
): Promise<void> {
  await page.route("**/api/v1/auth/oidc/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ enabled: false, providerName: "SSO", faceMode }),
    }),
  );
  await page.goto("/login");
  await fillLoginForm(page, account);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  if (faceMode === "dev") {
    await expect(page).toHaveURL(/\/dev(\?|$)/, { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1, name: "开发工作台" })).toBeVisible({
      timeout: 15_000,
    });
  } else {
    await expect(page).toHaveURL(/\/apps$/, { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1, name: "应用大厅" })).toBeVisible({
      timeout: 15_000,
    });
  }
}

export interface PortalTestUser {
  id: string;
  username: string;
  password: string;
}

export async function createPortalUser(
  adminPage: Page,
  username: string,
  password = "portal-password-1",
): Promise<PortalTestUser> {
  const made = await adminPage.request.post("/api/v1/users", { data: { username, password } });
  expect(made.status()).toBe(201);
  const id = ((await made.json()) as { account: { id: string } }).account.id;
  return { id, username, password };
}

export async function createGroupAndGrantProjects(
  adminPage: Page,
  groupName: string,
  memberIds: readonly string[],
  projectIds: readonly string[],
): Promise<string> {
  const madeGroup = await adminPage.request.post("/api/v1/groups", {
    data: { name: groupName, memberIds },
  });
  expect(madeGroup.status()).toBe(201);
  const groupId = ((await madeGroup.json()) as { group: { id: string } }).group.id;
  if (projectIds.length > 0) {
    const granted = await adminPage.request.put(`/api/v1/groups/${groupId}/projects`, {
      data: { projectIds },
    });
    expect(granted.status()).toBe(200);
  }
  return groupId;
}

export async function openSignedInContext(
  browser: Browser,
  baseURL: string | undefined,
  credentials: Credentials,
): Promise<{ ctx: BrowserContext; page: Page; clean: () => void }> {
  const ctx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  const page = await ctx.newPage();
  const clean = watchForMistakes(page);
  await signIn(page, credentials);
  return { ctx, page, clean };
}

export async function createAndDeployPortalProject(
  adminPage: Page,
  slug: string,
  title: string,
  serverTag: string,
): Promise<{ id: string; slug: string }> {
  const project = await ensureProject(adminPage, slug, title);
  await pushFiles(project.id, { "nexus.deploy.json": declaration() });
  const serverId = await ensureServer(
    adminPage,
    `门户假机-${serverTag}`,
    `portal-${serverTag}.example.internal`,
  );
  const binding = await ensureBinding(adminPage, project.id, serverId);
  const release = await startRelease(adminPage, binding.id);
  await waitRelease(adminPage, release.id, "succeeded");
  return project;
}

export async function assertAppsRefresh500PreservesCard(
  page: Page,
  card: Locator,
  requestId = "req-portal-apps-500",
): Promise<void> {
  const appsRoute = /\/api\/v1\/portal\/apps$/;
  await page.route(appsRoute, (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "internal_error", message: "模拟大厅故障", requestId },
      }),
    }),
  );
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(page.getByText("应用清单拉取失败")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(`请求号 ${requestId}`)).toBeVisible();
  await expect(card).toBeVisible();
  await expect(page.getByText("还没有可用的应用")).toHaveCount(0);
  await page.unroute(appsRoute);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(page.getByText("应用清单拉取失败")).toHaveCount(0, { timeout: 15_000 });
}

export async function assertStageNarrowToggleAndKeepAlive(
  sPage: Page,
  appId: string,
  stageSubpath: string,
  stageTitle: string,
  tag: string,
): Promise<void> {
  let iframeLoads = 0;
  await sPage.route(`**/${stageSubpath}/`, (route) => {
    iframeLoads += 1;
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: '<!doctype html><html lang="zh-CN"><body><label>现场草稿<input id="draft" /></label></body></html>',
    });
  });

  await sPage.goto("/apps");
  await appCardOf(sPage, stageTitle).getByRole("link", { name: "打开应用" }).click();
  await expect(sPage).toHaveURL(new RegExp(`/apps\\?open=${appId}$`), { timeout: 15_000 });
  const toolbar = sPage.getByRole("banner", { name: "应用舞台工具条" });
  await expect(toolbar.getByRole("heading", { level: 1, name: stageTitle })).toBeVisible();
  expect(
    await sPage.evaluate(() => {
      const scroller = document.querySelector("div.overflow-y-auto");
      return scroller === null || scroller.scrollHeight <= scroller.clientHeight;
    }),
  ).toBe(true);

  const frameInput = sPage.frameLocator("iframe").getByLabel("现场草稿");
  await frameInput.fill("未保存的现场表单数据 99");
  const iframeEl = await sPage.locator("iframe").elementHandle();

  await toolbar.getByRole("button", { name: "就地提意见" }).click();
  const stageDrawer = sPage.getByRole("dialog", { name: `就地提意见 · ${stageTitle}` });
  await expect(stageDrawer).toHaveAttribute("aria-modal", "true");
  await sPage.setViewportSize({ width: 430, height: 932 });
  await expectFitsHorizontally(sPage);
  await sPage.setViewportSize({ width: 1280, height: 800 });

  await stageDrawer.getByLabel("意见内容", { exact: true }).fill(`舞台原位反馈 ${tag}`);
  await stageDrawer.getByRole("button", { name: "提交意见", exact: true }).click();
  await expect(stageDrawer.getByText("意见已提交")).toBeVisible({ timeout: 15_000 });
  await sPage.keyboard.press("Escape");
  await expect(stageDrawer).toBeHidden();
  await expect(toolbar.getByRole("button", { name: "就地提意见" })).toBeFocused();

  expect(iframeLoads).toBe(1);
  expect(await sPage.evaluate((el) => document.querySelector("iframe") === el, iframeEl)).toBe(
    true,
  );
  await expect(frameInput).toHaveValue("未保存的现场表单数据 99");

  await sPage.setViewportSize({ width: 430, height: 932 });
  await expect
    .poll(async () => (await sPage.locator("aside").first().boundingBox())?.x ?? 0)
    .toBeLessThanOrEqual(-240);
  await expectFitsHorizontally(sPage);
  const toggle = toolbar.getByRole("button", { name: "展开导航" });
  await toggle.click();
  await expect(mainNav(sPage)).toBeInViewport({ ratio: 1 });
  await expect(mainNav(sPage).getByRole("link", { name: "应用列表", exact: true })).toBeVisible();
  await sPage.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await sPage.setViewportSize({ width: 1280, height: 800 });

  const backToHall = mainNav(sPage).getByRole("link", { name: "应用列表", exact: true });
  await expect(backToHall).toHaveClass(/bg-fill-strong/);
  await backToHall.click();
  await expect(sPage).toHaveURL(/\/apps$/, { timeout: 15_000 });
  await expect(mainNav(sPage).getByRole("link", { name: "应用大厅", exact: true })).toBeVisible();
}

export async function assertProdBridgeCreateProjectJump(
  prodPage: Page,
  account: Credentials,
): Promise<void> {
  let ssoNextPath: string | undefined;
  await prodPage.route("**/api/v1/bridge/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        mode: "prod",
        nodeId: "prod-e2e",
        targetDevOrigin: "https://dev.example.internal",
        outboxPending: 0,
        outboxFailed: 0,
      }),
    }),
  );
  await prodPage.route("**/api/v1/bridge/sso-tickets", (route) => {
    ssoNextPath = (route.request().postDataJSON() as { nextPath?: string }).nextPath;
    return route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "bridge_peer_unreachable", message: "offline", requestId: "req-br-502" },
      }),
    });
  });
  await mockFaceAndSignIn(prodPage, "prod", account);
  await prodPage.getByRole("button", { name: "新建我的工程" }).click();
  await expect(prodPage.getByText("请求号 req-br-502")).toBeVisible({ timeout: 15_000 });
  expect(ssoNextPath).toBe("/dev");
}
