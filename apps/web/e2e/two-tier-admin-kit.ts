import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  declaration,
  ensureBinding,
  ensureServer,
  pushFiles,
  startRelease,
  waitRelease,
} from "./deploy-kit.ts";
import { expectFitsHorizontally } from "./servers-kit.ts";
import { signIn } from "./sign-in.ts";
import { watchForMistakes } from "./watch.ts";

export interface TestActor {
  id: string;
  username: string;
  displayName: string;
  password: string;
}

export interface OpenedActor {
  ctx: BrowserContext;
  page: Page;
  clean: () => void;
}

export const mainNav = (page: Page): Locator => page.getByRole("navigation", { name: "主导航" });
export const focusHeader = (page: Page): Locator =>
  page.getByRole("region", { name: "选中工程抬头" });
export const prodRowOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "生产应用清单" }).locator("li").filter({ hasText: needle });
export const appCardOf = (page: Page, needle: string): Locator =>
  page.getByRole("list", { name: "应用清单" }).locator("li").filter({ hasText: needle });

export async function createTestUser(
  adminPage: Page,
  username: string,
  displayName: string,
  password = "two-tier-password-1",
): Promise<TestActor> {
  const res = await adminPage.request.post("/api/v1/users", {
    data: { username, displayName, password },
  });
  expect(res.status()).toBe(201);
  const id = ((await res.json()) as { account: { id: string } }).account.id;
  return { id, username, displayName, password };
}

export async function openActorPage(
  browser: Browser,
  baseURL: string | undefined,
  actor: TestActor,
): Promise<OpenedActor> {
  const ctx = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  const page = await ctx.newPage();
  const clean = watchForMistakes(page);
  await signIn(page, { username: actor.username, password: actor.password });
  return { ctx, page, clean };
}

export async function deployProjectForPortal(
  adminPage: Page,
  projectId: string,
  tag: string,
): Promise<void> {
  await pushFiles(projectId, { "nexus.deploy.json": declaration() });
  const serverId = await ensureServer(
    adminPage,
    `两级权限假机-${tag}`,
    `tta-${tag}.example.internal`,
  );
  const binding = await ensureBinding(adminPage, projectId, serverId);
  const release = await startRelease(adminPage, binding.id);
  await waitRelease(adminPage, release.id, "succeeded");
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

export async function transferProjectAdminViaDrawer(
  chiefPage: Page,
  projectId: string,
  projectTitle: string,
  fromActor: TestActor,
  toActor: TestActor,
): Promise<void> {
  await chiefPage.goto(`/projects/${projectId}`);
  await expect(chiefPage.getByRole("heading", { level: 1, name: projectTitle })).toBeVisible({
    timeout: 15_000,
  });
  await chiefPage.getByRole("button", { name: "协作与权限" }).click();
  const drawer = chiefPage.getByRole("dialog", { name: `协作与权限 · ${projectTitle}` });
  const adminsRegion = drawer.getByRole("region", { name: "工程管理员" });
  const currentList = adminsRegion.getByRole("list", { name: "当前工程管理员清单" });

  await expect(
    currentList.locator("li").filter({ hasText: fromActor.username }).getByRole("button", {
      name: "移除",
    }),
  ).toBeDisabled();

  await adminsRegion.getByLabel("搜索管理员候选人").fill(toActor.username);
  await adminsRegion
    .getByRole("list", { name: "工程管理员候选人清单" })
    .locator("li")
    .filter({ hasText: toActor.username })
    .getByRole("button", { name: "设为管理员", exact: true })
    .click();

  await currentList
    .locator("li")
    .filter({ hasText: fromActor.username })
    .getByRole("button", { name: "移除", exact: true })
    .click();
  await expect(
    currentList.locator("li").filter({ hasText: toActor.username }).getByRole("button", {
      name: "移除",
    }),
  ).toBeDisabled();

  await adminsRegion.getByRole("button", { name: "保存工程管理员", exact: true }).click();
  await expect(
    adminsRegion.getByText("确认后被移除的原管理员将立即失去本工程的管理权。"),
  ).toBeVisible();
  await adminsRegion.getByRole("button", { name: /^再点一次确认移交/ }).click();
  await expect(adminsRegion.getByText("工程管理员已更新")).toBeVisible({ timeout: 15_000 });
  await drawer.getByRole("button", { name: "关闭", exact: true }).last().click();
}
